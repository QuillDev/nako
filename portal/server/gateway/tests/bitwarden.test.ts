import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupUnconfirmed, loginSite, signInSubmitted, usernameRequired } from "../desktops/bitwarden.ts";

const origin = "https://accounts.example.test";
const first = "A".repeat(32);
const second = "B".repeat(32);
const youtube = "https://www.youtube.com";
const google = "https://accounts.google.com";

// Fake the browser, service responses and external CLI, never a real profile.
function chrome() {
  const state = {
    stage: "", active: "", redirect: google, totp: false, targets: [first], loader: "original", url: origin + "/login", secure: true, focused: true,
    form: true, disconnected: false, navigating: false, refuseClose: false, attempts: new Array<string>(),
  };
  function visit(username: string, action: string, value: string) {
    if (state.stage === "account") return username === state.active ? "verified" : "wrong";
    if (state.stage === "signIn" && action === "click") {
      state.url = state.redirect;
      state.stage = state.redirect === google ? "email" : "password";
    } else if (action === "email" && value === "personal@example.test") {
      state.stage = "password";
    } else if (action === "password") {
      state.attempts.push(value === "personal@example.test-password" ? "personal" : "other");
      state.stage = state.redirect !== google ? "rejected" : state.totp ? "code" : "phone";
    } else if (action === "code" && value === "012345") {
      state.active = "personal@example.test";
      state.url = youtube;
      state.stage = "settings";
    } else return state.stage;
    state.loader = crypto.randomUUID();
    return "sent";
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, listener) {
      const path = new URL(request.url).pathname;
      if (path === "/json/new" && decodeURIComponent(new URL(request.url).search.slice(1)) === youtube) {
        state.targets.push(second);
        state.stage = state.active ? "settings" : "signIn";
        state.url = youtube;
        return Response.json({ type: "page", id: second });
      }
      if (path === `/json/close/${second}`) {
        if (!state.refuseClose) state.targets = [first];
        return new Response(null);
      }
      if (path === "/approve" && state.stage === "phone") {
        state.active = "personal@example.test";
        state.url = youtube;
        state.stage = "settings";
        return new Response(null);
      }
      if (path === "/reload") { state.loader = crypto.randomUUID(); return new Response(null); }
      if (path === "/json/version") return Response.json({});
      if (path === "/json/list" && state.refuseClose) return new Response("Browser disconnected");
      if (path === "/json/list") return Response.json(state.targets.map(id => ({ type: "page", id, url: state.url })));
      if (listener.upgrade(request, { data: path.split("/").at(-1)! })) return;
      return new Response(null, { status: 404 });
    },
    websocket: {
      data: "",
      message(ws, text) {
        if (ws.data === "control") {
          if (text === "acquire") ws.send('{"type":"control-state","state":"active"}');
          return;
        }
        const { id, method, params } = JSON.parse(String(text));
        const reply = (result: unknown) => ws.send(JSON.stringify({ id, result }));
        const frame = { id: ws.data, loaderId: state.loader, url: state.url, securityOrigin: new URL(state.url).origin, secureContextType: "Secure" };
        if (method === "Security.enable") {
          const visibleSecurityState = { securityState: state.secure ? "secure" : "insecure", certificateSecurityState: {} };
          ws.send(JSON.stringify({ method: "Security.visibleSecurityStateChanged", params: { visibleSecurityState } }));
          reply({});
        } else if (method === "Page.getFrameTree") reply({ frameTree: { frame } });
        else if (method === "Page.createIsolatedWorld") reply({ executionContextId: 2 });
        else if (method === "Runtime.evaluate") reply({ result: state.focused ? { objectId: state.loader } : { value: false } });
        else if (method === "Page.navigate") {
          state.url = params.url;
          state.stage = params.url === `${youtube}/account` ? "account" : "done";
          reply({});
        } else if (method === "Runtime.callFunctionOn" && ws.data === second) {
          const [username, action, value] = params.arguments.map((arg: { value: string }) => arg.value);
          if (state.navigating && state.stage === "password" && !action) {
            state.navigating = false;
            state.loader = crypto.randomUUID();
            ws.send(JSON.stringify({ id, error: { message: "Execution context was destroyed." } }));
          } else reply({ result: { value: visit(username, action, value) } });
        } else if (method === "Runtime.callFunctionOn") {
          const args = params.arguments.map((arg: { value: string }) => arg.value);
          if (args.length === 1) { reply({ result: { value: state.form } }); return; }
          state.attempts.push(args.includes("second-password") ? "second" : "other");
          if (state.disconnected) ws.close();
          else reply({ result: { value: true } });
        } else reply({});
      },
    },
  });
  return { state, port: server.port!, [Symbol.dispose]: () => server.stop(true) };
}

test("only a single focused, secure HTTPS tab can start sign-in", async () => {
  using desk = chrome();
  const { state, port } = desk;
  expect(await loginSite(port)).toBe(origin);
  for (const invalid of [{ focused: false }, { targets: [first, second] }, { secure: false },
    { url: "http://accounts.example.test" }, { url: "https://user@accounts.example.test" }]) {
    const saved = { ...state };
    Object.assign(state, invalid);
    await expect(loginSite(port)).rejects.toThrow("open one focused https sign-in page.");
    Object.assign(state, saved);
  }
  expect(state.attempts).toEqual([]);
});

function account(username: string, uri = origin + "/login") {
  return { type: 1, login: { username, password: `${username}-password`, uris: [{ uri }] } };
}

// Run the entire workflow with a throwaway HOME, not a PATH override. Simulate an
// already-signed-in CLI; no real profile or credentials are available to it.
async function isolated(items: unknown[], script: string) {
  const home = mkdtempSync(join(tmpdir(), "bitwarden-test-"));
  try {
    const bin = join(home, ".local/bin");
    const build = join(home, ".local/share/bw-cli/node_modules/@bitwarden/cli/build");
    for (const dir of [bin, build, join(home, ".config/nako-bitwarden")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(build, "bw.js"), `#!/bin/sh
      case "$1" in
        status) echo '{"status":"locked","userId":"fixture"}';;
        unlock) touch unlocked used; echo fixture-session;;
        sync) test -f unlocked;;
        get) test -f unlocked && test "$2" = totp && echo 012345;;
        list) test -f unlocked && echo '${JSON.stringify(items)}';;
        lock) rm -f unlocked;;
        *) exit 1;;
      esac
    `, { mode: 0o700 });
    symlinkSync(join(build, "bw.js"), join(bin, "bw"));
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: home, env: { HOME: home, NAKO_BUN_HOME: join(home, "nako"), XDG_CONFIG_HOME: join(home, ".config"),
        XDG_RUNTIME_DIR: join(home, "run"), TMPDIR: "/tmp", PATH: `${bin}:/usr/bin:/bin` },
      stdout: "pipe", stderr: "pipe", timeout: 8_000,
    });
    const [code, output, errors] = await Promise.all([proc.exited, Bun.readableStreamToText(proc.stdout), Bun.readableStreamToText(proc.stderr)]);
    expect(errors).toBe("");
    expect(code).toBe(0);
    expect(await Bun.file(join(home, ".config/nako-bitwarden/unlocked")).exists()).toBe(false);
    return output;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function attempt(desk: ReturnType<typeof chrome>, items: unknown[], options: {
  select?: string; username?: string; private?: boolean; reload?: boolean; cancel?: boolean; replay?: boolean;
} = {}) {
  const script = `
    import { loginSite, bitwardenSignIn } from ${JSON.stringify(import.meta.resolve("../desktops/bitwarden.ts"))};
    const port = ${desk.port};
    const origin = await loginSite(port);
    const controller = new AbortController();
    const signIn = () => bitwardenSignIn(port, origin,
      name => name === "BW_CLIENTID" ? "user.fixture" : "fixture", controller.signal,
      ${JSON.stringify(options.username)}, async () => {
        if (${!!options.cancel}) controller.abort();
        return ${options.private !== false};
      }, ${options.select ? `async options => options.find(o => o.username === ${JSON.stringify(options.select)})?.username` : "undefined"});
    if (${!!options.reload}) await fetch("http://127.0.0.1:" + port + "/reload");
    const statuses = [await signIn()];
    if (${!desk.state.form} && await Bun.file(process.env.HOME + "/.config/nako-bitwarden/used").exists()) throw new Error("Unexpected vault unlock");
    if (${!!options.replay}) statuses.push(await signIn());
    console.log(JSON.stringify(statuses));
  `;
  return JSON.parse(await isolated(items, script));
}

const stopped = "sign-in stopped. check the page and account.";

test("only exact HTTPS origins count; a choice is private, case-sensitive and single use", async () => {
  using desk = chrome();
  const items = [account("first"), account("second")];
  const other = ["https://accounts.example.test.invalid", "https://sub.accounts.example.test", "http://accounts.example.test",
    "https://accounts.example.test:444", "https://other@accounts.example.test"].map(uri => account("second", uri));
  expect(await attempt(desk, other)).toEqual([stopped]);
  expect(await attempt(desk, [items[1], { type: "invalid" }])).toEqual([stopped]);
  expect(await attempt(desk, [{ ...items[1], reprompt: 1 }])).toEqual([stopped]);
  expect(await attempt(desk, items)).toEqual([usernameRequired]);
  expect(await attempt(desk, [items[1]], { select: "first" })).toEqual([stopped]);
  expect(await attempt(desk, [items[0], { ...items[1], name: "second-password" }])).toEqual([stopped]);
  expect(await attempt(desk, items, { username: "SECOND" })).toEqual([stopped]);
  expect(await attempt(desk, [items[1], items[1]], { username: "second" })).toEqual([stopped]);
  expect(desk.state.attempts).toEqual([]);
  expect(await attempt(desk, [...other, items[1]])).toEqual([signInSubmitted]);
  expect(await attempt(desk, items, { username: "second", replay: true })).toEqual([signInSubmitted, stopped]);
  expect(desk.state.attempts).toEqual(["second", "second"]);
});

test("unsupported forms, navigation, privacy loss or cancellation prevent submission; losing Chrome during submission blocks sharing", async () => {
  using desk = chrome();
  for (const options of [{ reload: true }, { private: false }, { cancel: true }]) {
    expect(await attempt(desk, [account("second")], options)).toEqual([stopped]);
  }
  expect(desk.state.attempts).toEqual([]);
  desk.state.form = false;
  expect(await attempt(desk, [account("second")])).toEqual([expect.stringContaining("one page")]);
  expect(desk.state.attempts).toEqual([]);
  desk.state.form = true;
  desk.state.disconnected = true;
  expect(await attempt(desk, [account("second")])).toEqual([cleanupUnconfirmed]);
  expect(desk.state.attempts).toEqual(["second"]);
});

test("only stopped desktops upgrade; sign-in follows the owner’s voice, pointer and account context, not remote instructions", async () => {
  using desk = chrome();
  const script = `import { exercise } from ${JSON.stringify(import.meta.resolve("./private-seat.ts"))}; await exercise(${desk.port});`;
  await isolated([{ ...account("first"), name: "Personal" }, { ...account("second"), name: "Work" }], script);
  expect(desk.state.attempts).toEqual(["second", "second", "other", "second", "other"]);
}, 10_000);

test("Dive uses the requested YouTube email, not another account’s label, and resumes only after Google approval", async () => {
  using desk = chrome();
  const work = account("work@example.test", google);
  const items = [
    { ...work, name: "personal@example.test", login: { ...work.login, password: null, fido2Credentials: [{ rpId: "google.com" }] } },
    account("personal@example.test", google),
  ];
  const script = `import { exercise } from ${JSON.stringify(import.meta.resolve("./private-seat.ts"))}; await exercise(${desk.port}, true);`;
  await isolated(items, script);
  expect(desk.state.attempts).toEqual(["personal"]);
  expect(desk.state.url).toBe(`${youtube}/`);
}, 10_000);

test("YouTube verifies existing accounts, stops on redirects or passkey-only logins and can use a saved authenticator", async () => {
  using desk = chrome();
  const script = `
    import { youtubeSignIn } from ${JSON.stringify(import.meta.resolve("../desktops/youtube.ts"))};
    const result = await youtubeSignIn(${desk.port}, name => name === "BW_CLIENTID" ? "user.fixture" : "fixture",
      new AbortController().signal, async () => true, async ([account]) => account.username, () => {});
    console.log(result);
  `;
  const login = account("personal@example.test", google);
  desk.state.active = "work@example.test";
  expect(await isolated([login], script)).toContain("different account");
  expect(desk.state.targets).toEqual([first]);
  desk.state.active = "";
  desk.state.redirect = "https://accounts.google.com.example.test";
  const redirect = await isolated([login], script);
  expect(desk.state.attempts).toEqual([]);
  expect(redirect).toContain("left the supported Google flow");
  expect(desk.state.targets).toEqual([first]);
  desk.state.redirect = google;
  const key = { ...login, login: { ...login.login, password: null, fido2Credentials: [{ rpId: "google.com" }] } };
  desk.state.active = login.login.username;
  expect(await isolated([key], script)).toContain("Signed in to YouTube");
  expect(desk.state.attempts).toEqual([]);
  desk.state.active = "";
  expect(await isolated([key], script)).toContain("passkey");
  expect(desk.state.url).toBe(youtube);
  expect(desk.state.attempts).toEqual([]);
  expect(desk.state.targets).toEqual([first]);
  desk.state.navigating = true;
  desk.state.totp = true;
  const saved = { ...login, id: crypto.randomUUID(), login: { ...key.login, password: login.login.password, totp: "fixture" } };
  expect(await isolated([saved], script)).toContain("Signed in to YouTube");
  expect(desk.state.attempts).toEqual(["personal"]);
  desk.state.active = "work@example.test";
  desk.state.refuseClose = true;
  expect(await isolated([login], script)).toContain(cleanupUnconfirmed);
}, 10_000);
