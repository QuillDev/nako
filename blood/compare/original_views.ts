/**
 * Runs original agent tests, unchanged, against a built Blood server: each function they import asks Blood's HTTP API instead.
 *
 * Run from agent/, after `bun install` there:
 *   NAKO_BLOOD_BINARY=<server binary> bun test --preload ../blood/compare/original_views.ts tests/docs-view.test.ts tests/gateway-view.test.ts tests/claude-resets.test.ts
 *
 * Three things differ from calling the TypeScript. Blood's log page always holds 50 rows, so a smaller `limit` is cut here. Where the document store
 * is comes from the server's environment, so `resolveDocStoreRoot` stays the TypeScript's. An asset's path is found by its bytes.
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { afterAll, mock } from "bun:test";
import { createHash } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.env.NAKO_BLOOD_BINARY ?? ""), agent = resolve(import.meta.dir, "../../agent/src");
const top = mkdtempSync(join(tmpdir(), "nako-original-")), running: ChildProcess[] = [], proxies: { stop(force: boolean): unknown }[] = [];
afterAll(async () => { for (const p of running) p.kill("SIGKILL"); for (const p of proxies) await p.stop(true); rmSync(top, { recursive: true, force: true }); });
const fresh = () => mkdtempSync(join(top, "home-"));

type Answer = { status: number; type: string; disposition: string; body: Buffer };
/** Asks with curl, because the document functions answer at once rather than with a promise. */
function ask(port: number, path: string, params: [string, string][] = []): Answer {
  const query = params.length ? `?${new URLSearchParams(params)}` : "", body = join(top, "body");
  writeFileSync(body, "");
  const r = spawnSync("curl", ["-s", "--max-time", "30", "-o", body, "-w", "%{http_code}\n%{content_type}\n%header{content-disposition}", "-H", "authorization: Bearer made-up", `http://127.0.0.1:${port}/api/${path}${query}`], { encoding: "utf8" });
  const [status = "0", type = "", disposition = ""] = r.stdout.split("\n");
  return { status: Number(status), type, disposition, body: readFileSync(body) };
}
const read = (a: Answer) => { if (a.status !== 200) throw new Error(`Blood answered ${a.status}: ${a.body}`); return JSON.parse(a.body.toString()); };

function start(home: string, env: Record<string, string> = {}): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = probe.port!; probe.stop(true);
  const log = openSync(join(top, "log"), "a");
  running.push(spawn(binary, [], { cwd: home, stdio: ["ignore", log, log], env: { PATH: join(top, "bin"), HOME: home, NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(home, "nako.db"), NAKO_BLOOD_TOKEN: "made-up", ...env } }));
  for (let i = 0; i < 200; i++) { if (ask(port, "me").status === 200) return port; Bun.sleepSync(50); }
  throw new Error(`Blood didn't start: ${readFileSync(join(top, "log"), "utf8").slice(-800)}`);
}

// Documents
const docs = { ...await import(join(agent, "docs-view.ts")) }, docServers = new Map<string, number>();
const docServer = (home: string) => { if (!docServers.has(home)) docServers.set(home, start(home)); return docServers.get(home)!; };
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name));
mock.module(join(agent, "docs-view.ts"), () => ({
  ...docs,
  listCachedDocs: (home: string) => read(ask(docServer(home), "docs")),
  searchCachedDocs: (home: string, q: string, limit: number) => read(ask(docServer(home), "docs/search", [["q", q], ["limit", String(limit)]])),
  readCachedDocContent(home: string, id: string, tab: string | null) {
    const a = ask(docServer(home), "docs/item", tab ? [["id", id], ["tab", tab]] : [["id", id]]);
    if (a.status === 404) throw new docs.DocNotFoundError(id);
    return read(a);
  },
  resolveCachedDocAsset(home: string, id: string, name: string) {
    const a = ask(docServer(home), "docs/asset", [["id", id], ["name", name]]);
    // The request itself is refused when the name isn't a plain file name.
    if (a.status === 404 || (a.status === 400 && name.includes("/"))) throw new docs.DocNotFoundError(id);
    if (a.status !== 200) throw new Error(`Blood answered ${a.status}`);
    return { path: files(join(home, "doc-store")).find(f => readFileSync(f).equals(a.body)), content_type: a.type, filename: /filename="([^"]*)"/.exec(a.disposition)?.[1] };
  },
  parseCsvRows(text: string) {
    const home = fresh(), dir = join(home, "doc-store/repo/sheet"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "content.csv"), text);
    const db = new Database(join(home, "doc-store/index.sqlite"));
    db.run("CREATE TABLE docs (doc_id TEXT, name TEXT, doc_type TEXT, folder_path TEXT, modified_time TEXT, last_synced_at TEXT, source TEXT, web_view_link TEXT, meta_json TEXT, local_path TEXT, trashed INTEGER)");
    db.run("INSERT INTO docs VALUES ('s', 'Sheet', 'sheet', '', '', '', 'local', '', '{}', 'sheet', 0)"); db.close();
    const { rows, truncated } = read(ask(docServer(home), "docs/item", [["id", "s"]]));
    return { rows, truncated };
  },
}));

// The gateway log. The tests write with the TypeScript, to a file Blood has open.
const database = { ...await import(join(agent, "db/database.ts")) }, view = { ...await import(join(agent, "db/gateway-view.ts")) };
let opened = "";
mock.module(join(agent, "db/database.ts"), () => ({ ...database, openDatabase: (path: string) => { if (path === ":memory:") { opened = fresh(); path = join(opened, "nako.db"); } return database.openDatabase(path); } }));
/** Blood with its own connections, to a stand-in Discord that runs as another process, because `ask` blocks this one. */
function connected(home: string, bots: Record<string, string>, namers: Record<string, any>): number {
  if (Object.keys({ ...bots, ...namers }).some(p => p !== "discord")) throw new Error("only Discord is stood in for");
  const script = join(home, "discord.ts"), said = join(home, "discord.port"), asked = join(home, "asked");
  writeFileSync(asked, "");
  writeFileSync(script, `import { appendFileSync, writeFileSync } from "node:fs";
const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req, server) {
  if (req.headers.get("upgrade") === "websocket") return server.upgrade(req) ? undefined : new Response(null, { status: 400 });
  const channel = new URL(req.url).pathname.split("/").at(-1); appendFileSync(${JSON.stringify(asked)}, channel + "\\n");
  return Response.json({ id: channel, type: 0, name: "lunch" });
}, websocket: { open(ws) { ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } })); }, message(ws, m) { const v = JSON.parse(String(m));
  if (v.op === 2) ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "S", user: { id: ${JSON.stringify(bots.discord ?? "BOT")} } } })); if (v.op === 1) ws.send('{"op":11}'); } } });
writeFileSync(${JSON.stringify(said)}, String(s.port));`);
  running.push(spawn(process.execPath, [script], { stdio: "ignore" }));
  let at = ""; for (let i = 0; i < 200 && !at; i++) { try { at = readFileSync(said, "utf8"); } catch {} if (!at) Bun.sleepSync(25); }
  const db = new Database(join(home, "nako.db")); db.run("insert or replace into kv values('config:default', ?)", [JSON.stringify({ modules: { discord: { enabled: true } } })]); db.close();
  writeFileSync(join(home, ".env"), "DISCORD_BOT_TOKEN=made-up\n");
  const port = start(home, { NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_DISCORD_API: `http://127.0.0.1:${at}`, NAKO_BLOOD_DISCORD_GATEWAY: `ws://127.0.0.1:${at}/socket` });
  // The module's error goes away once Discord has accepted the bot. Reading the filters instead would already ask for names.
  for (let i = 0; i < 200; i++) { if (!read(ask(port, "modules")).find((m: any) => m.name === "discord").error) return port; Bun.sleepSync(50); }
  throw new Error("Blood didn't connect");
}
const list = (v: unknown): string[] => v == null ? [] : (Array.isArray(v) ? v : [v]).map(String);
mock.module(join(agent, "db/gateway-view.ts"), () => ({ ...view, GatewayView: class {
  #home = opened; #started = 0; #bots: Record<string, string> = {}; #namers: Record<string, (c: string) => Promise<string | null>> = {};
  knowBot(platform: string, id: string) { this.#bots[platform] = id; }
  nameChannels(platform: string, namer: (c: string) => Promise<string | null>) { this.#namers[platform] = namer; }
  /** Started at the first read, once the test has said which platforms are connected. */
  get #port() { return this.#started ||= Object.keys({ ...this.#bots, ...this.#namers }).length ? connected(this.#home, this.#bots, this.#namers) : start(this.#home); }
  async stream(f: any = {}) {
    const params = ["platform", "channel", "user", "kind", "text", "before"].flatMap(k => list(f[k]).map((v): [string, string] => [k, v]));
    const page = read(ask(this.#port, "gateway/log", f.to ? [...params, ["to", "nako"]] : params));
    if (!f.limit) return page;
    const rows = page.rows.slice(0, f.limit); return { rows, before: rows.length === f.limit ? rows.at(-1).at : null };
  }
  async filters() {
    const page = read(ask(this.#port, "gateway/filters")), asked = join(this.#home, "asked");
    // The test's own function hears about each channel the stand-in was asked for.
    if (this.#namers.discord) { for (const c of readFileSync(asked, "utf8").split("\n").filter(Boolean)) await this.#namers.discord(c); writeFileSync(asked, ""); }
    return page;
  }
  #one(a: Answer) { return a.status === 404 ? null : read(a); }
  async message(platform: string, channel: string, message: string) { return this.#one(ask(this.#port, "gateway/message", [["platform", platform], ["channel", channel], ["message", message]])); }
  async context(platform: string, channel: string, message: string, dir = "around") { return this.#one(ask(this.#port, "gateway/context", [["platform", platform], ["channel", channel], ["message", message], ["dir", dir]])); }
} }));

// Usage. Blood reaches providers through a proxy, which here hands each request to the test's own fetch.
const usage = { ...await import(join(agent, "providers/usage.ts")) }, resets = { ...await import(join(agent, "providers/claude-resets.ts")) };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
const HOSTS: Record<string, string> = { anthropic: "https://api.anthropic.com", openrouter: "https://openrouter.ai/api/v1" };
function usageServer(home: string, fetchImpl: Fetch): number {
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url), [, name = "", ...rest] = url.pathname.split("/");
    return fetchImpl(`${HOSTS[name]}/${rest.join("/")}${url.search}`, { method: req.method, headers: req.headers, ...(req.method === "POST" ? { body: await req.text() } : {}) });
  } });
  proxies.push(proxy); return start(home, { NAKO_BLOOD_PROVIDER_PROXY: `http://127.0.0.1:${proxy.port}` });
}
const api = (port: number, path: string, body?: object) => fetch(`http://127.0.0.1:${port}/api/${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer made-up", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const account = async (port: number, provider: string) => { const r = await api(port, `usage?provider=${provider}`); if (!r.ok) throw new Error(await r.text()); return ((await r.json()) as any).providers[0].accounts[0]; };
mock.module(join(agent, "providers/usage.ts"), () => ({ ...usage, async openRouterUsage(key: { apiKey: string }, fetchImpl: Fetch) {
  const home = fresh(); writeFileSync(join(home, ".env"), `OPENROUTER_API_KEY=${key.apiKey}\n`);
  return account(usageServer(home, fetchImpl), "openrouter");
} }));
mkdirSync(join(top, "bin"));
writeFileSync(join(top, "bin/claude"), `#!/usr/bin/python3 -I
import json, sys
if "--version" in sys.argv: print("2.1.400 (Claude Code)"); sys.exit()
ask = json.loads(sys.stdin.readline())
print(json.dumps({"type": "control_response", "response": {"request_id": ask["request_id"], "response": {"rate_limits": {"five_hour": {"utilization": 5}}}}}), flush=True)
`); chmodSync(join(top, "bin/claude"), 0o755);
type Login = { key: string; organizationId: string; token: string };
mock.module(join(agent, "providers/claude-resets.ts"), () => ({ ...resets, ClaudeResets: class {
  #port = 0;
  constructor(readonly fetchImpl: Fetch) {}
  #server(login: Login) {
    if (this.#port) return this.#port;
    const home = fresh(), dir = join(home, "claude-logins/one"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: login.token, refreshToken: "made-up", expiresAt: Date.now() + 3_600_000 } }));
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: login.key, organizationUuid: login.organizationId, emailAddress: "a@example.com" } }));
    return this.#port = usageServer(home, this.fetchImpl);
  }
  /** Blood names the account by a hash of who it is. */
  #name(login: Login) { return createHash("sha256").update(JSON.stringify([login.key, login.organizationId])).digest("hex"); }
  async availability(login: Login) {
    const got = (await account(this.#server(login), "claude-subscription")).resets;
    return got && { ...got, account: got.account === this.#name(login) ? login.key : got.account };
  }
  async redeem(login: Login, grant: string) {
    const r = await api(this.#server(login), "usage/reset", { provider: "claude-subscription", account: this.#name(login), grant }), said = await r.json() as any;
    if (!r.ok) throw new Error(said.message ?? said.error ?? JSON.stringify(said));
    return { redeemed: said.message === "Claude limits reset." };
  }
} }));
