// Runs only in the throwaway home set up by bitwarden.test.ts.
import { z } from "zod";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureRootDirs, type AppConfig } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { DesktopReply } from "../desktops/request.ts";
import { desktopManager } from "../desktops/reaper.ts";
import { desktops } from "../modules/desktops/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { createSkydive } from "../modules/skydive/index.ts";
import { turnPolicy } from "../policy.ts";
import { NakoRuntime } from "../runtime.ts";
import { createBuiltinTools } from "../tools/index.ts";
import { PortalLink } from "../transports/portal-link.ts";

function simulateAgent(runtime: NakoRuntime, host: ModuleHost, config: AppConfig, rootHome: string) {
  const heard: string[] = [];
  const help: string[] = [];
  const loginTurns: string[] = [];
  const replays: unknown[] = [];
  const flags = { decline: false };
  runtime.facade.runTurn = async request => {
    const sessionId = request.session.id;
    const chatId = request.session.chat_id ?? "";
    const ctx = { sessionId, chatId, accountId: "default", platform: "portal", rootHome, cwd: rootHome, signal: request.signal };
    const policy = await turnPolicy(runtime, request, config, host);
    assert(!policy.guest);
    const tool = policy.turnTools?.find(t => t.name === "desktop_sign_in");
    if (chatId.startsWith("skydive-")) help.push(request.text);
    if (!policy.teamWorkspace && policy.onlyTools?.has("skydive_sign_in")) {
      loginTurns.push(request.text);
      if (!flags.decline) {
        const login = host.tools(config).find(t => t.name === "skydive_sign_in")!;
        const result = login.execute({}, ctx);
        replays.push(await login.execute({}, ctx));
        loginTurns.push(JSON.stringify(await result));
      }
    }
    if (tool) heard.push(JSON.stringify(await tool.execute({ name: "studio" }, ctx)));
    return { outcome: "success", text: "Done" };
  };
  return { heard, help, loginTurns, flags, replays };
}

export async function exercise(port: number, youtube = false) {
  const home = homedir();
  const rootHome = join(home, "nako");
  assert.equal(process.env.NAKO_BUN_HOME, rootHome);
  const { root, seat, instance } = setup(home, port);
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  runtime.vault().put("BW_CLIENTID", "user.fixture");
  runtime.vault().put("BW_PASSWORD", "fixture");
  const sent: string[] = [];
  let handoff: ((kind: "login" | "help") => void) | undefined;
  const guide = createSkydive((_, _prefix, _ended, voice, ask) => {
    handoff = ask;
    return { send: text => { sent.push(text); }, status: () => "Sharing", activity: () => [], stop() {}, audio: voice ? () => "" : undefined };
  });
  let transcript = "Log me in.";
  const host = new ModuleHost({ runtime, modules: [desktops, guide], portal: async () => ({ transcript, durationMs: 900 }),
    notify: async () => {}, post: async () => {}, judge: async ({ text }) => ({ respond: text !== "Don’t", reason: "" }) });
  const config = await runtime.config.update(d => { d.desktops = { root }; d.modules = { desktops: { enabled: true }, skydive: { enabled: true } }; });
  host.start();
  await host.sync();
  const manager = desktopManager(config, rootHome);
  const tools = createBuiltinTools({ rootHome, sessions: runtime.store, config });
  const link = new PortalLink(runtime, { modules: host });
  const method = link.methods().desktop_view;
  const view = async (request: object) => DesktopReply.parse(await Reflect.apply(method, null, ["studio", { instance, ...request }]));
  const { heard, help, loginTurns, replays, flags } = simulateAgent(runtime, host, config, rootHome);
  try {
    const { ticket } = await view({ action: "open" });
    let revision: number | undefined;
    const input = async (skydive?: object, pointer?: object) => {
      const reply = await view({ action: "input", events: [], ticket, revision, skydive, pointer });
      revision = reply.revision;
      return reply;
    };
    async function until(ready: (reply: z.infer<typeof DesktopReply>) => boolean) {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const reply = await input();
        if (ready(reply)) return reply;
        await Bun.sleep(5);
      }
      throw new Error("No matching viewer response");
    }
    const choice = () => until(reply => !!reply.choice);
    const submitted = () => until(reply => !reply.signingIn && !!reply.skydive?.message.includes("submitted"));
    const speak = async (words: string) => {
      transcript = words;
      for (const volume of [12, 0, 0]) await input({ kind: "audio", pcm: Buffer.alloc(28800, volume).toString("base64") });
    };
    const used = join(home, ".config/nako-bitwarden/used");
    if (youtube) {
      await input({ kind: "guided_call" });
      await speak("Ask Nako to sign into YouTube as personal@example.test with my passkey.");
      await until(reply => !!reply.signingIn);
      assert.match((await until(reply => !reply.signingIn)).skydive?.message ?? "", /passkey/i);
      assert.match(sent.at(-1)!, /stopped/i);
      await speak("Please sign into YouTube as personal@example.test.");
      await until(reply => !!reply.signingIn);
      const phone = await until(reply => !reply.signingIn || !!reply.signingIn.includes("phone"));
      assert.match(phone.signingIn ?? phone.skydive?.message ?? "", /phone/);
      assert.equal(phone.skydive?.activity, undefined);
      assert.equal(await manager.preview("studio"), null);
      assert.equal(sent.length, 1);
      await fetch(`http://127.0.0.1:${port}/approve`);
      const done = await until(reply => !reply.signingIn && loginTurns.some(t => /account verified/i.test(t)));
      assert.match(done.skydive?.message ?? "", /Signed in to YouTube/);
      assert(done.skydive?.active);
      assert.match(sent.at(-1)!, /account verified/i);
      assert(sent.every(text => !/personal|@|phone|password|passkey/i.test(text)));
      assert.doesNotMatch(loginTurns.join(" "), /personal|@|phone|example.test|youtube|passkey/i);
      assert.deepEqual(help, []);
      await view({ action: "close", ticket });
      return;
    }
    await input({ kind: "direct", text: "Find my saved theme" });
    await until(() => help.length > 0);
    assert.match(help[0]!, /Find my saved theme$/);
    await input({ kind: "stop" });
    await input({ kind: "call" });
    handoff?.("login");
    assert(!(await input()).signingIn);
    assert(!existsSync(used));
    await speak("Sign into the store with my profile.");
    await until(reply => !!reply.skydive?.message.includes("sign-in form"));
    assert(!existsSync(used));
    assert.equal(help.length, 1);
    assert.deepEqual(loginTurns, []);
    flags.decline = true;
    await speak("Log me in.");
    await until(reply => (loginTurns.length > 0 && !reply.signingIn) || !!reply.choice);
    assert(!existsSync(used));
    assert.equal(loginTurns.length, 1);
    flags.decline = false;
    await speak("Could you go ahead and sign in, please?");
    const prompt = await choice();
    assert.equal(prompt.signingIn, "https://accounts.example.test");
    assert.equal(prompt.skydive?.activity, undefined);
    assert.deepEqual(prompt.choice?.accounts, ["Personal · first", "Work · second"]);
    assert(!JSON.stringify(prompt).includes("second-password"));
    assert.equal(await manager.preview("studio"), null);
    const browser = await tools.registry.call("browser_exec", { desktop: "studio", language: "bun", code: "console.log('visible')" },
      { sessionId: "owner", accountId: "default", rootHome, cwd: rootHome });
    assert.match(JSON.stringify(browser), /private/);
    await assert.rejects(view({ action: "open" }));
    await input(undefined, { id: crypto.randomUUID(), index: 0, select: true });
    await input(undefined, { id: prompt.choice.id, index: 1, select: false });
    await speak("This one.");
    assert((await submitted()).skydive?.active);
    await view({ action: "input", events: [], ticket, revision: prompt.revision, skydive: { kind: "audio", pcm: "", text: "Work" } });
    await until(() => loginTurns.some(t => /submitted/i.test(t) && /not confirmed/i.test(t)));
    assert(z.tuple([z.object({ error: z.string() })]).safeParse(replays).success);
    assert.doesNotMatch(loginTurns.join(" "), /first|second|Work|example.test/);
    assert(sent.every(text => !text.includes("second") && !text.includes("Work")));
    assert.equal(help.length, 1);
    await input({ kind: "audio", pcm: "", text: "Ask Nako to sign me in" });
    await submitted();
    assert.match(sent.at(-1)!, /submitted/i);
    assert.doesNotMatch(sent.at(-1)!, /second/);
    assert.equal(help.length, 1);
    await input({ kind: "audio", pcm: "", text: "Don't use the work account" });
    await input({ kind: "audio", pcm: "", text: "Log me in" });
    const different = await choice();
    await input(undefined, { id: different.choice!.id, index: 0xffffffff, select: true });
    await until(reply => !reply.signingIn);
    await input({ kind: "stop" });
    await input({ kind: "guided_call" });
    await Bun.file(used).delete();
    await speak("Don’t");
    await until(reply => !!reply.skydive?.message.includes("Don’t"));
    await speak("Log me in.");
    await until(reply => !!reply.skydive?.message.includes("sign-in form"));
    assert(!existsSync(used));
    await speak("Could you please sign in?");
    await choice();
    await speak("Um, just use my personal account please.");
    assert((await submitted()).skydive?.active);
    await input({ kind: "stop" });
    await input({ kind: "guided_call" });
    await speak("Log me in");
    await choice();
    await input({ kind: "audio" });
    await until(reply => !reply.signingIn);
    await input({ kind: "stop" });
    await input({ kind: "direct", text: "Open the work or personal account" });
    await input({ kind: "direct", text: "Log me in" });
    const ambiguous = await choice();
    await input(undefined, { id: ambiguous.choice!.id, index: 0xffffffff, select: true });
    await until(reply => !reply.signingIn);
    await input({ kind: "direct", text: "Open the work account" });
    await input({ kind: "direct", text: "Log me in" });
    await submitted();
    await input({ kind: "stop" });
    await assert.rejects(view({ action: "input", ticket, events: [] }), /reopen/i);
    await assert.rejects(input(), /expired/i);
    const chat = (text: string) => runtime.handleInbound({ platform: "portal", userId: "owner", sender: { type: "user", id: "owner" }, chatId: "private-chat", text });
    await Bun.file(used).delete();
    await chat("Log me in with my passkey on studio");
    assert.match(heard.at(-1)!, /passkey/i);
    await chat("Login");
    await chat("Don’t log me in.");
    await chat("Log me in to another.example.test");
    await chat("Log me in on another desktop");
    await chat("Log me in with my work account if ready");
    assert(!existsSync(used));
    await chat("Log me in with my personal account on studio");
    assert.match(heard.at(-1) ?? "", /submitted/);
    assert(!heard.join("").includes("first"));
    await Bun.file(used).delete();
    writeFileSync(join(seat, "unavailable"), "");
    await chat("Log me in");
    assert(!existsSync(used));

    await upgrade(manager);
  } finally {
    tools.shutdown();
    host.stop();
    await runtime.close();
  }
}

async function upgrade(manager: ReturnType<typeof desktopManager>) {
  const home = homedir();
  const root = manager.root;
  const instance = crypto.randomUUID();
  // A running profile must stay intact. Opting in after shutdown keeps it
  // as a backup, never as the profile used for a private login.
  const old = join(root, "legacy");
  const profile = join(old, "chrome-profile");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "Preferences"), "original");
  const ports = Array.from({ length: 3 }, () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }));
  writeFileSync(join(old, "env"), `KIND=wayland\nDESK_NAME=legacy\nPROFILE=${profile}\nDESK_ID=${instance}\n` +
    `STREAM_PORT=${ports[0].port}\nVIEWER_PORT=${ports[1].port}\nCDP_PORT=${ports[2].port}\n`);
  for (const listener of ports) listener.stop(true);
  const state = (active: string) => writeFileSync(join(home, ".local/bin/systemctl"),
    `#!/bin/sh\necho LoadState=loaded\necho ActiveState=${active}\necho Job=\n`);
  state("active");
  await assert.rejects(manager.enablePrivateSignIn("legacy"));
  assert.equal(readFileSync(join(profile, "Preferences"), "utf8"), "original");
  state("inactive");
  const backup = await manager.enablePrivateSignIn("legacy");
  assert.equal(readFileSync(join(backup, "Preferences"), "utf8"), "original");
  assert(!existsSync(profile));
  assert.notEqual(manager.read("legacy")?.instance, instance);
  assert.equal(manager.read("legacy")?.target, "nako-private@legacy.service");
}

function setup(home: string, port: number) {
  const root = join(home, ".local/share/nako-desks");
  const dir = join(root, "studio");
  const helpers = join(home, ".local/share/nako-waydesk");
  const units = join(home, ".config/systemd/user");
  const seat = join(home, "run/nako-waydesk-studio");
  for (const path of [dir, helpers, units, seat]) mkdirSync(path, { recursive: true });
  for (const unit of ["private", "share"]) writeFileSync(join(units, `nako-${unit}@.service`), "");
  const instance = crypto.randomUUID();
  writeFileSync(join(dir, "env"), `KIND=wayland\nDESK_ID=${instance}\nTARGET=nako-private@studio.service\nSTREAM_PORT=9001\nVIEWER_PORT=${port}\nCDP_PORT=${port}\n`);
  writeFileSync(join(seat, "identity"), `${instance} fixture 9001 ${port} ${port}\n`);
  writeFileSync(join(seat, "privacy"), `${instance} shared ${"a".repeat(32)}\n`);
  writeFileSync(join(home, ".local/bin/systemctl"), "#!/bin/sh\necho ActiveState=active\n", { mode: 0o700 });
  writeFileSync(join(helpers, "capture"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(join(helpers, "privacy"), `#!/bin/sh
    set -eu
    cd "$XDG_RUNTIME_DIR/nako-waydesk-$2"
    read id state gen < privacy
    test "$id" = "$3" && test "$gen" = "$4" || exit 1
    gen=$(tr -d - < /proc/sys/kernel/random/uuid)
    if [ "$1" = resume ]; then echo "$id shared $gen" > privacy; exit; fi
    test "$1" = hold
    test ! -e unavailable
    echo "$id private $gen" > privacy
    echo private
    cat >/dev/null
  `, { mode: 0o700 });
  return { root, seat, instance };
}
