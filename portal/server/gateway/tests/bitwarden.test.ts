import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { originAllowedForItem } from "../auth/flows.ts";
import { filterLogins, type CredentialProvider, type LoginSecret, type LoginSummary } from "../auth/providers.ts";
import { createBrowserAuthTools } from "../auth/tools.ts";
import { generateTotp } from "../auth/totp.ts";
import { defineModule } from "../modules/api.ts";
import { createBitwarden } from "../modules/bitwarden/index.ts";
import { BITWARDEN_EXTENSION_ORIGIN, BITWARDEN_PROVIDER_ID, BITWARDEN_PROVIDER_TITLE, CliBitwardenVault, type BitwardenVault } from "../modules/bitwarden/vault.ts";
import { desktops } from "../modules/desktops/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { MODULES } from "../modules/index.ts";
import { privateBrief } from "../modules/skydive/codriver.ts";
import { createSkydive } from "../modules/skydive/index.ts";
import { NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const html = (body: string) => new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { "content-type": "text/html" } });

const CHROME = ["google-chrome", "chromium", "chromium-browser", "google-chrome-stable"]
  .map((name) => Bun.which(name))
  .find(Boolean);

async function launchIsolatedChrome(dir: string): Promise<{ cdpPort: number; stop: () => void }> {
  const profile = join(dir, "chrome-profile");
  mkdirSync(profile, { recursive: true });
  const proc = Bun.spawn(
    [
      CHROME!, "--headless=new", "--no-sandbox", "--disable-gpu",
      "--password-store=basic", "--use-mock-keychain",
      "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check", "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore", env: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  const portFile = join(profile, "DevToolsActivePort");
  let cdpPort = 0;
  for (let i = 0; i < 100; i++) {
    if (existsSync(portFile)) {
      const line = readFileSync(portFile, "utf8").split("\n")[0]?.trim() ?? "";
      if (/^\d+$/.test(line)) {
        cdpPort = Number(line);
        if (await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false)) break;
      }
    }
    await Bun.sleep(100);
  }
  if (!cdpPort) {
    proc.kill();
    throw new Error("Isolated Chrome did not open CDP port");
  }
  const stop = () => { try { proc.kill(); } catch { /* ignore */ } };
  cleanups.push(stop);
  return { cdpPort, stop };
}

function makeFakeVault(
  items: Array<Omit<LoginSecret, "provider" | "passkeyExtensionOrigin">>,
  meta: { id?: string; title?: string; extensionOrigin?: string } = {},
): BitwardenVault & { syncCalls: number; secretFetches: number; closed: boolean } {
  const providerId = meta.id ?? BITWARDEN_PROVIDER_ID;
  const providerTitle = meta.title ?? BITWARDEN_PROVIDER_TITLE;
  const extensionOrigin = meta.extensionOrigin ?? BITWARDEN_EXTENSION_ORIGIN;
  const fullItems: LoginSecret[] = items.map((i) => ({
    ...i,
    provider: providerId,
    passkeyExtensionOrigin: extensionOrigin,
  }));
  const summaries: LoginSummary[] = fullItems.map((i) => ({
    provider: providerId,
    id: i.id,
    name: i.name,
    username: i.username,
    uris: i.uris,
    methods: [
      ...(i.password ? (["password"] as const) : []),
      ...(i.totpSecret ? (["totp"] as const) : []),
      ...(i.passkeyRpIds.length ? (["passkey"] as const) : []),
    ],
    ...(i.passkeyRpIds.length ? { passkey_rp_ids: i.passkeyRpIds } : {}),
  }));
  let syncedAt: number | null = null;
  return {
    id: providerId,
    title: providerTitle,
    syncCalls: 0,
    secretFetches: 0,
    closed: false,
    async warm() { this.syncCalls++; syncedAt = Date.now(); },
    async refresh() { this.syncCalls++; syncedAt = Date.now(); },
    async listLogins(opts = {}) {
      const cached = !opts.refresh && syncedAt !== null;
      if (!cached) { this.syncCalls++; syncedAt = Date.now(); }
      return { ...filterLogins(summaries, opts.query), cached, synced_at: syncedAt };
    },
    async getLoginSecret(itemId: string) {
      this.secretFetches++;
      const found = fullItems.find((i) => i.id === itemId);
      if (!found) throw new Error(`${providerTitle} login item not found`);
      return found;
    },
    async getTotpCode(_itemId: string, totpSecret?: string | null) {
      return totpSecret ? generateTotp(totpSecret)?.code ?? null : null;
    },
    async close() { this.closed = true; },
  };
}

async function moduleWorld(
  vault: BitwardenVault,
  desk?: { name: string; cdpPort: number; owner: string | null },
  extraProviders: CredentialProvider[] = [],
) {
  const rootHome = tempDir("nako-bw-mod-");
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  runtime.vault().put("BW_ID", "user.test-client-id");
  runtime.vault().put("BW_SEC", "test-client-secret");
  runtime.vault().put("BW_PW", "test-master-password");
  const bw = createBitwarden({ createVault: () => vault, hasBinary: () => true });
  const extraModules = extraProviders.map((provider) => defineModule({
    name: provider.id,
    title: provider.title,
    settings: z.object({}),
    credentials: () => provider,
    start: async () => ({}),
  }));
  const host = new ModuleHost({
    runtime,
    modules: [desktops, bw, ...extraModules, createSkydive()],
    portal: async () => ({}),
    notify: async () => undefined,
    post: async () => undefined,
    judge: async () => null,
  });
  host.start();
  cleanups.push(async () => { host.stop(); await runtime.close(); });

  const authTools = createBrowserAuthTools({
    rootHome,
    vault: runtime.vault(),
    getConfig: () => runtime.config.get(),
    credentialProviders: (cfg) => host.credentialProviders(cfg),
  });
  const tool = (name: string) => authTools.find((t) => t.name === name)!;

  if (desk) {
    const dir = join(rootHome, "desktops", desk.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "env"),
      [
        `DESK_NAME=${desk.name}`, `DESK_ID=${crypto.randomUUID()}`, "KIND=wayland",
        `CDP_PORT=${desk.cdpPort}`, "VIEWER_PORT=19999",
        ...(desk.owner ? [`OWNER_SESSION=${desk.owner}`] : []), "LAST_USED=1",
      ].join("\n") + "\n",
    );
  }
  return { rootHome, runtime, host, tool };
}

function startMockGoogleServer() {
  let signedInUser: string | null = null;
  const submittedPasswords: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/youtube") {
        if (signedInUser) {
          return html(`<button id="avatar-btn" onclick="document.getElementById('acct-menu').style.display='block'">Avatar</button><div id="acct-menu" style="display:none"><yt-formatted-string id="email">${signedInUser}</yt-formatted-string></div><script>window.ytcfg = { get: (k) => k === 'LOGGED_IN' };</script>`);
        }
        return html(`<a aria-label="Sign in" href="/ServiceLogin?continue=/youtube">Sign in</a>`);
      }
      if (url.pathname === "/ServiceLogin") {
        return html(`<form method="POST" action="/identifier"><input id="identifierId" name="identifier" type="text" autocomplete="username" /><div id="identifierNext"><button type="submit">Next</button></div></form>`);
      }
      if (url.pathname === "/identifier" && req.method === "POST") {
        const id = String((await req.formData()).get("identifier") ?? "");
        return Response.redirect(`${url.origin}/pwd?email=${encodeURIComponent(id)}`, 303);
      }
      if (url.pathname === "/pwd" && req.method === "GET") {
        const email = url.searchParams.get("email") ?? "";
        return html(`<div data-profile-identifier="${email}">${email}</div><form method="POST" action="/pwd?email=${encodeURIComponent(email)}"><input name="Passwd" type="password" /><div id="passwordNext"><button type="submit">Next</button></div></form>`);
      }
      if (url.pathname === "/pwd" && req.method === "POST") {
        const email = url.searchParams.get("email") ?? "";
        const pw = String((await req.formData()).get("Passwd") ?? "");
        submittedPasswords.push(pw);
        if (pw !== "google-test-pw-42") return html(`<div role="alert">Wrong password. Try again.</div>`);
        signedInUser = email;
        return Response.redirect(`${url.origin}/selfie-nudge`, 303);
      }
      if (url.pathname === "/selfie-nudge") {
        return html(`<h1>Add a selfie, just in case</h1><a href="/youtube" aria-label="Not now" style="display:inline-block;width:80px;height:30px"></a>`);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, submittedPasswords };
}

function oktaGetPage(url: URL, authedUser: string | null, clickedOktaVerify: { hit: boolean }): Response | null {
  const u = url.searchParams.get("u") ?? "";
  if (url.pathname === "/login") {
    return html(`<form data-se="o-form" method="POST" action="/okta-id"><input name="identifier" type="text" /><input type="submit" value="Next" /></form>`);
  }
  if (url.pathname === "/factor-picker-1") {
    return html(`<div data-se="identifier">${u}</div><h2>Select from the following options</h2><div data-se="okta_verify"><a href="/okta-verify-push">Get a push notification</a></div><div data-se="okta_password"><a data-se="authenticator-button" href="/okta-pw?u=${encodeURIComponent(u)}">Password</a></div>`);
  }
  if (url.pathname === "/okta-verify-push") {
    clickedOktaVerify.hit = true;
    return html(`Waiting for Okta Verify push`);
  }
  if (url.pathname === "/okta-pw") {
    return html(`<div data-se="identifier">${u}</div><form data-se="o-form" method="POST" action="/okta-pw?u=${encodeURIComponent(u)}"><input name="credentials.passcode" type="password" /><button type="submit">Verify</button></form>`);
  }
  if (url.pathname === "/factor-picker-2") {
    return html(`<div data-se="identifier">${u}</div><h2>Verify it's you with a security method</h2><div data-se="okta_verify"><a href="/okta-verify-push">Okta Verify</a></div><div data-se="google_otp"><a data-se="authenticator-button" href="/okta-totp?u=${encodeURIComponent(u)}">Google Authenticator</a></div>`);
  }
  if (url.pathname === "/okta-totp") {
    return html(`<div data-se="identifier">${u}</div><h2>Verify with Google Authenticator</h2><form data-se="o-form" method="POST" action="/okta-totp?u=${encodeURIComponent(u)}"><input name="credentials.passcode" type="text" autocomplete="one-time-code" /><button type="submit">Verify</button></form>`);
  }
  if (url.pathname === "/dashboard") {
    return html(`<div class="okta-dashboard" data-se="user-menu">${authedUser}</div>`);
  }
  return null;
}

function startMockOktaServer(totpSecret: string) {
  const clickedOktaVerify = { hit: false };
  let authedUser: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET") return oktaGetPage(url, authedUser, clickedOktaVerify) ?? new Response("not found", { status: 404 });
      const form = await req.formData();
      const u = url.searchParams.get("u") ?? "";
      if (url.pathname === "/okta-id") {
        return Response.redirect(`${url.origin}/factor-picker-1?u=${encodeURIComponent(String(form.get("identifier") ?? ""))}`, 303);
      }
      if (url.pathname === "/okta-pw") {
        if (String(form.get("credentials.passcode") ?? "") !== "okta-pw-secret-99") return html(`<div class="okta-form-infobox-error">Invalid passcode</div>`);
        return Response.redirect(`${url.origin}/factor-picker-2?u=${encodeURIComponent(u)}`, 303);
      }
      if (url.pathname === "/okta-totp") {
        const code = String(form.get("credentials.passcode") ?? "").trim();
        const now = generateTotp(totpSecret, Date.now())?.code;
        const prev = generateTotp(totpSecret, Date.now() - 30_000)?.code;
        if (code !== now && code !== prev) return html(`<div class="okta-form-infobox-error">Invalid code</div>`);
        authedUser = u;
        return Response.redirect(`${url.origin}/dashboard`, 303);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, clickedOktaVerify };
}

function startMockSafetyServer() {
  const leaked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/evil-login" && req.method === "GET") {
        return html(`<form method="POST" action="/evil-login"><input name="Passwd" type="password" /><button type="submit">Next</button></form>`);
      }
      if (url.pathname === "/evil-login" && req.method === "POST") {
        leaked.push(String((await req.formData()).get("Passwd") ?? ""));
        return html(`captured`);
      }
      if (url.pathname === "/wrong-account") {
        return html(`<div data-profile-identifier="other@example.test">other@example.test</div><form method="POST" action="/evil-login"><input name="Passwd" type="password" /><button type="submit">Next</button></form>`);
      }
      if (url.pathname === "/challenge/pk") {
        return html(`<form method="POST" action="/evil-login"><button>Sign in with a passkey</button></form>`);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, leaked };
}

function startMockGenericServer() {
  let loggedInAs: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/login" && req.method === "GET") {
        return html(`<form method="POST" action="/login"><input name="email" type="email" /><input name="password" type="password" /><button type="submit">Sign in</button></form>`);
      }
      if (url.pathname === "/login" && req.method === "POST") {
        const form = await req.formData();
        if (form.get("email") === "gen@example.test" && form.get("password") === "gen-secret-777") {
          loggedInAs = "gen@example.test";
          return Response.redirect(`${url.origin}/app`, 303);
        }
        return html(`<div role="alert">Invalid credentials</div>`);
      }
      if (url.pathname === "/app") return html(`<span data-signed-in-account="${loggedInAs ?? ""}">Welcome</span>`);
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}` };
}

test("Bitwarden plugs into the unified browser_list_logins / browser_sign_in surface alongside other providers, validates vault secrets, and caches non-secret metadata", async () => {
  expect(MODULES.map((m) => m.name)).toContain("bitwarden");
  const vault = makeFakeVault([
    {
      id: "item-google",
      name: "Personal Google",
      username: "alice@example.test",
      password: "super-secret-password-999",
      totpSecret: "JBSWY3DPEHPK3PXP",
      uris: ["https://accounts.google.com", "https://google.com"],
      passkeyRpIds: ["google.com"],
    },
    {
      id: "item-okta",
      name: "Work Okta",
      username: "alice@work.example.test",
      password: "okta-secret-password-888",
      totpSecret: "NB2W45DFOIZA",
      uris: ["https://work.okta.com"],
      passkeyRpIds: [],
    },
  ]);
  const onePass = makeFakeVault([
    {
      id: "op-github",
      name: "GitHub",
      username: "alice-dev",
      password: "op-secret-password-111",
      totpSecret: null,
      uris: ["https://github.com"],
      passkeyRpIds: [],
    },
  ], { id: "onepassword", title: "1Password" });
  const { host, rootHome, tool } = await moduleWorld(vault, undefined, [onePass]);

  const bwView = (await host.view()).find((v) => v.name === "bitwarden");
  expect(bwView).toMatchObject({ name: "bitwarden", title: "Bitwarden", enabled: false });
  expect(bwView?.fields.map((f) => [f.key, f.kind])).toEqual([
    ["client_id", "secret"],
    ["client_secret", "secret"],
    ["password", "secret"],
    ["server_url", "text"],
  ]);

  await expect(host.set("bitwarden", { enabled: true })).rejects.toThrow("Select Client ID");
  await expect(host.set("bitwarden", { settings: { client_id: "MISSING_SECRET" } })).rejects.toThrow("select an existing vault secret");

  await host.set("bitwarden", {
    enabled: true,
    settings: { client_id: "BW_ID", client_secret: "BW_SEC", password: "BW_PW", server_url: "" },
  });
  await host.set("onepassword", { enabled: true });

  const listTool = tool("browser_list_logins");
  const signInTool = tool("browser_sign_in");
  expect(signInTool.parameters.safeParse({ desktop: "d1", login_id: "--help" }).success).toBe(false);
  expect(signInTool.parameters.safeParse({ desktop: "d1", login_id: "item-1", url: "file:///etc/passwd" }).success).toBe(false);

  const ctx: ToolContext = { sessionId: "owner-1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const first = (await listTool.execute({ query: "https://www.youtube.com/", refresh: false }, ctx)) as Record<string, unknown>;
  expect(JSON.stringify(first)).not.toContain("super-secret-password-999");
  expect(JSON.stringify(first)).not.toContain("JBSWY3DPEHPK3PXP");
  expect(first).toMatchObject({
    providers: [
      { id: "nako", title: "Nako Passkeys" },
      { id: "bitwarden", title: "Bitwarden" },
      { id: "onepassword", title: "1Password" },
    ],
    total: 1,
    logins: [{ provider: "bitwarden", id: "item-google", username: "alice@example.test", methods: ["password", "totp", "passkey"] }],
  });

  // Multiple providers answer through the same unified browser_list_logins tool
  const all = (await listTool.execute({ refresh: false }, ctx)) as { logins: LoginSummary[] };
  expect(all.logins.map((l) => `${l.provider}:${l.id}`).toSorted()).toEqual([
    "bitwarden:item-google",
    "bitwarden:item-okta",
    "onepassword:op-github",
  ]);
  const onlyOp = (await listTool.execute({ provider: "onepassword", refresh: false }, ctx)) as { logins: LoginSummary[] };
  expect(onlyOp.logins.map((l) => `${l.provider}:${l.id}`)).toEqual(["onepassword:op-github"]);

  const syncsBeforeSecond = vault.syncCalls;
  const second = (await listTool.execute({ query: "work.okta.com", provider: "bitwarden", refresh: false }, ctx)) as Record<string, unknown>;
  expect(second).toMatchObject({ cached: true, logins: [{ provider: "bitwarden", id: "item-okta" }] });
  expect(vault.syncCalls).toBe(syncsBeforeSecond);

  await listTool.execute({ query: "work.okta.com", provider: "bitwarden", refresh: true }, ctx);
  expect(vault.syncCalls).toBe(syncsBeforeSecond + 1);

  await expect(listTool.execute({ query: "google.com", refresh: false }, { ...ctx, coworkerAccess: true })).rejects.toThrow("owner chats");
  await expect(listTool.execute({ query: "google.com", refresh: false }, { ...ctx, accountId: "member-1" })).rejects.toThrow("owner chats");

  await host.set("bitwarden", { enabled: false });
  expect(vault.closed).toBe(true);
  expect(await listTool.execute({ query: "google.com", provider: "bitwarden", refresh: false }, ctx)).toMatchObject({
    error: 'Credential provider "bitwarden" is not enabled.',
  });
});

test("CliBitwardenVault isolates appdata, passes secrets only via env, reuses in-memory session without re-unlocking, and locks on close", async () => {
  const dir = tempDir("nako-bw-cli-");
  const logFile = join(dir, "bw-calls.log");
  const fakeBw = join(dir, "bw");
  writeFileSync(
    fakeBw,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$* | appdata=\${BITWARDENCLI_APPDATA_DIR:-} | has_session=\${BW_SESSION:+1}" >> ${JSON.stringify(logFile)}
state_file="\${BITWARDENCLI_APPDATA_DIR}/state"
case "\${1:-}" in
  status) [ -f "$state_file" ] && echo '{"status":"locked","serverUrl":null}' || echo '{"status":"unauthenticated","serverUrl":null}' ;;
  login) [ -n "\${BW_CLIENTID:-}" ] && [ -n "\${BW_CLIENTSECRET:-}" ] && touch "$state_file" ;;
  unlock) [ "\${BW_PASSWORD:-}" = "master-pw-secret" ] && echo "session-token-xyz" ;;
  sync) [ "\${BW_SESSION:-}" = "session-token-xyz" ] ;;
  list) [ "\${BW_SESSION:-}" = "session-token-xyz" ] && echo '[{"id":"id-1","type":1,"name":"Example","login":{"username":"u@example.com","password":"pw-value-123","totp":"JBSWY3DPEHPK3PXP","uris":[{"uri":"https://example.com/login?token=leak"}]}}]' ;;
  get) [ "\${BW_SESSION:-}" = "session-token-xyz" ] && echo '{"id":"id-1","type":1,"name":"Example","login":{"username":"u@example.com","password":"pw-value-123","totp":"JBSWY3DPEHPK3PXP","uris":[{"uri":"https://example.com/login?token=leak"}]}}' ;;
  lock) ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(fakeBw, 0o755);

  const vault = new CliBitwardenVault({
    rootHome: dir,
    bwPath: fakeBw,
    getCredentials: () => ({ clientId: "cid", clientSecret: "csec", password: "master-pw-secret" }),
  });

  const listed = await vault.listLogins({ query: "example.com" });
  expect(listed.cached).toBe(false);
  expect(listed.logins).toEqual([
    { provider: "bitwarden", id: "id-1", name: "Example", username: "u@example.com", uris: ["https://example.com/login"], methods: ["password", "totp"] },
  ]);
  expect((await vault.listLogins({ query: "example.com" })).cached).toBe(true);

  const secret = await vault.getLoginSecret("id-1");
  expect(secret.password).toBe("pw-value-123");
  expect(await vault.getTotpCode("id-1", secret.totpSecret)).toMatch(/^\d{6}$/);
  await vault.close();

  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  expect(calls.every((line) => line.includes(`appdata=${join(dir, "bitwarden")}`))).toBe(true);
  expect(calls.every((line) => !line.includes("master-pw-secret") && !line.includes("session-token-xyz"))).toBe(true);
  expect(calls.filter((line) => line.startsWith("unlock "))).toHaveLength(1);
  expect(calls.filter((line) => line.startsWith("sync "))).toHaveLength(1);
  expect(calls.filter((line) => line.startsWith("list "))).toHaveLength(1);
  expect(calls.filter((line) => line.startsWith("get item id-1"))).toHaveLength(1);
  expect(calls.at(-1)).toStartWith("lock ");
});

test("originAllowedForItem enforces exact Okta tenant and loopback port origins while allowing accounts.google.com for Google logins", () => {
  expect(originAllowedForItem("https://accounts.google.com/v3/signin", { uris: ["https://google.com"] })).toBe(true);
  expect(originAllowedForItem("https://evil.sites.google.com/login", { uris: ["https://google.com"] })).toBe(false);
  expect(originAllowedForItem("https://acme.okta.com/login", { uris: ["https://acme.okta.com"] })).toBe(true);
  expect(originAllowedForItem("https://other.okta.com/login", { uris: ["https://acme.okta.com"] })).toBe(false);
  expect(originAllowedForItem("http://127.0.0.1:41234/login", { uris: ["http://127.0.0.1:41234"] })).toBe(true);
  expect(originAllowedForItem("http://127.0.0.1:41235/login", { uris: ["http://127.0.0.1:41234"] })).toBe(false);
});

test("Dive private takeover guides Nako to use unified browser sign-in tools with active credential providers", () => {
  const withoutExternal = privateBrief("desk-a", "wayland", "log me in", "", undefined, []);
  expect(withoutExternal).toContain("browser_list_logins");
  expect(withoutExternal).toContain("browser-passkeys");

  const withProviders = privateBrief("desk-a", "wayland", "log me in", "", undefined, ["Bitwarden", "1Password"]);
  expect(withProviders).toContain("Bitwarden, 1Password");
  expect(withProviders).toContain("browser_list_logins");
  expect(withProviders).toContain('browser_sign_in(desktop="desk-a"');
});

test.if(Boolean(CHROME))("Google + YouTube flow handles type=text #identifierId, password autofill, optional selfie prompt with aria-label Not now, and verifies signed-in account under 5s", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-bw-chrome-google-"));
  const { origin, submittedPasswords } = startMockGoogleServer();
  const vault = makeFakeVault([{
    id: "google-personal", name: "Personal Google", username: "personal@example.test",
    password: "google-test-pw-42", totpSecret: null, uris: [origin], passkeyRpIds: [],
  }]);
  const { host, rootHome, tool } = await moduleWorld(vault, { name: "yt-test", cdpPort: chrome.cdpPort, owner: "s1" });
  await host.set("desktops", { enabled: true });
  await host.set("bitwarden", { enabled: true, settings: { client_id: "BW_ID", client_secret: "BW_SEC", password: "BW_PW" } });

  const signIn = tool("browser_sign_in");
  const ctx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const result = (await signIn.execute({ desktop: "yt-test", provider: "bitwarden", login_id: "google-personal", url: `${origin}/youtube`, timeout_s: 20 }, ctx)) as Record<string, unknown>;

  expect(result).toMatchObject({
    status: "signed_in", credential_provider: "bitwarden", provider: "google", account: "personal@example.test", verified: "account", url: `${origin}/youtube`,
    steps: ["navigate", "click_sign_in", "enter_identifier", "enter_password", "dismiss_prompt"],
  });
  expect((result.timing_ms as { total: number }).total).toBeLessThan(5000);
  expect(submittedPasswords).toEqual(["google-test-pw-42"]);
  expect(JSON.stringify(result)).not.toContain("google-test-pw-42");

  const again = (await signIn.execute({ desktop: "yt-test", provider: "bitwarden", login_id: "google-personal", url: `${origin}/youtube`, timeout_s: 20 }, ctx)) as Record<string, unknown>;
  expect(again).toMatchObject({ status: "already_signed_in", account: "personal@example.test", verified: "account" });
  expect(submittedPasswords).toHaveLength(1);
}, 30_000);

test.if(Boolean(CHROME))("Okta flow selects Password then Google Authenticator TOTP over Okta Verify push, and never leaks secrets", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-bw-chrome-okta-"));
  const totpSecret = "JBSWY3DPEHPK3PXP";
  const { origin, clickedOktaVerify } = startMockOktaServer(totpSecret);
  const vault = makeFakeVault([{
    id: "okta-work", name: "Work Okta", username: "worker@work.test",
    password: "okta-pw-secret-99", totpSecret, uris: [origin], passkeyRpIds: [],
  }]);
  const { host, rootHome, tool } = await moduleWorld(vault, { name: "okta-test", cdpPort: chrome.cdpPort, owner: "s1" });
  await host.set("desktops", { enabled: true });
  await host.set("bitwarden", { enabled: true, settings: { client_id: "BW_ID", client_secret: "BW_SEC", password: "BW_PW" } });

  const signIn = tool("browser_sign_in");
  const ctx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const result = (await signIn.execute({ desktop: "okta-test", provider: "bitwarden", login_id: "okta-work", url: `${origin}/login`, timeout_s: 20 }, ctx)) as Record<string, unknown>;

  expect(clickedOktaVerify.hit).toBe(false);
  expect(result).toMatchObject({
    status: "signed_in", credential_provider: "bitwarden", provider: "okta", account: "worker@work.test", verified: "account", url: `${origin}/dashboard`,
    steps: ["navigate", "enter_identifier", "select_password", "enter_password", "select_totp", "enter_totp"],
  });
  expect((result.timing_ms as { total: number }).total).toBeLessThan(5000);
  expect(JSON.stringify(result)).not.toContain("okta-pw-secret-99");
  expect(JSON.stringify(result)).not.toContain(totpSecret);
}, 30_000);

test.if(Boolean(CHROME))("refuses mismatched logins and does not launch a passkey without a matching site and browser provider", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-bw-chrome-safety-"));
  const { origin, leaked } = startMockSafetyServer();
  const vault = makeFakeVault([
    { id: "mismatch-origin-item", name: "Different Origin", username: "alice@example.test", password: "never-autofill-me", totpSecret: null, uris: ["https://legit.example.com"], passkeyRpIds: [] },
    { id: "matching-origin-item", name: "Matching Origin", username: "alice@example.test", password: "never-autofill-me-either", totpSecret: null, uris: [origin], passkeyRpIds: ["example.test"] },
    { id: "passkey-item", name: "Passkey", username: "alice@example.test", password: null, totpSecret: null, uris: [origin], passkeyRpIds: ["127.0.0.1"] },
  ]);
  const { host, rootHome, tool } = await moduleWorld(vault, { name: "safe-test", cdpPort: chrome.cdpPort, owner: "s1" });
  await host.set("desktops", { enabled: true });
  await host.set("bitwarden", { enabled: true, settings: { client_id: "BW_ID", client_secret: "BW_SEC", password: "BW_PW" } });

  const signIn = tool("browser_sign_in");
  const ctx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };

  const badOrigin = (await signIn.execute({ desktop: "safe-test", provider: "bitwarden", login_id: "mismatch-origin-item", url: `${origin}/evil-login`, timeout_s: 15 }, ctx)) as Record<string, unknown>;
  expect(badOrigin).toMatchObject({ status: "origin_mismatch", reason: "origin_mismatch" });

  const badAccount = (await signIn.execute({ desktop: "safe-test", provider: "bitwarden", login_id: "matching-origin-item", url: `${origin}/wrong-account`, timeout_s: 15 }, ctx)) as Record<string, unknown>;
  expect(badAccount).toMatchObject({ status: "account_mismatch", reason: "account_mismatch", account: "other@example.test" });

  const passkeyPause = (await signIn.execute({ desktop: "safe-test", provider: "bitwarden", login_id: "matching-origin-item", url: `${origin}/challenge/pk`, timeout_s: 15 }, ctx)) as Record<string, unknown>;
  expect(passkeyPause).toMatchObject({ status: "needs_user_action", reason: "passkey_approval" });

  const passkey = { desktop: "safe-test", provider: "bitwarden", login_id: "passkey-item", url: `${origin}/challenge/pk`, timeout_s: 15 };
  expect(await signIn.execute({ ...passkey, account: "other@example.test" }, ctx)).toMatchObject({ status: "account_mismatch" });
  expect(await signIn.execute(passkey, ctx)).toMatchObject({ status: "needs_user_action", reason: "passkey_provider_unavailable" });
  expect(leaked).toEqual([]);
  expect(JSON.stringify([badOrigin, badAccount, passkeyPause])).not.toContain("never-autofill-me");
}, 30_000);

test.if(Boolean(CHROME))("generic single-page username+password site signs in via any pluggable provider (e.g. 1Password) without provider-specific flow code", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-bw-chrome-generic-"));
  const { origin } = startMockGenericServer();
  const bwVault = makeFakeVault([]);
  const onePass = makeFakeVault([{
    id: "generic-1", name: "Generic App", username: "gen@example.test",
    password: "gen-secret-777", totpSecret: null, uris: [origin], passkeyRpIds: [],
  }], { id: "onepassword", title: "1Password" });
  const { host, rootHome, tool } = await moduleWorld(bwVault, { name: "gen-test", cdpPort: chrome.cdpPort, owner: "s1" }, [onePass]);
  await host.set("desktops", { enabled: true });
  await host.set("onepassword", { enabled: true });

  const signIn = tool("browser_sign_in");
  const ctx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const result = (await signIn.execute({ desktop: "gen-test", provider: "onepassword", login_id: "generic-1", url: `${origin}/login`, timeout_s: 15 }, ctx)) as Record<string, unknown>;

  expect(result).toMatchObject({
    status: "signed_in", credential_provider: "onepassword", provider: "generic", account: "gen@example.test", verified: "account",
    url: `${origin}/app`, steps: ["navigate", "enter_identifier", "enter_password"],
  });
  expect(JSON.stringify(result)).not.toContain("gen-secret-777");
}, 30_000);
