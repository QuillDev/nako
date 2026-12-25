/**
 * What the gateway log lists as its sources, from the real TypeScript Portal and gateway and from a built Blood server, with each module on,
 * off, and unable to start. Slack and Discord never answer here. The homes, tokens and logins are made up.
 *
 * Run from blood/: bun compare/log_sources.ts <server binary> <TypeScript checkout>
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const [binary, checkout] = process.argv.slice(2).map(p => resolve(p)) as [string, string], from = (path: string) => import(join(checkout, path));
const { openDatabase } = await from("agent/src/db/database.ts"), { SessionStore } = await from("agent/src/db/sessions.ts"), { ConfigStore } = await from("agent/src/db/config.ts"), { Store } = await from("portal/server/store/store.ts"), { SecretsVault } = await from("agent/src/vault/vault.ts");
const SIDES = ["TypeScript", "Blood"] as const; type Side = typeof SIDES[number];
const top = mkdtempSync(join(tmpdir(), "nls-")), web = join(top, "web"), data = join(top, "portal"), homes = { TypeScript: join(top, "ts"), Blood: join(top, "blood") };
const until = async <T>(f: () => T | Promise<T>, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) { try { const v = await f(); if (v) return v; } catch { /* not yet */ } } return undefined; };
const free = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };
let bad = 0, procs: Bun.Subprocess[] = [];
for (const d of [web, data, ...Object.values(homes)]) mkdirSync(d, { mode: 0o700 });
writeFileSync(join(web, "index.html"), "x"); writeFileSync(join(data, "local-token"), "made-up\n", { mode: 0o600 });
const key = new Uint8Array([1, 2, 3]), logins = new Store(join(data, "portal.db")); logins.addCredential(key, new Uint8Array([4]), 0, "test"); const cookie = `portal=${logins.startLogin(key)}`; logins.close();
const ON: Record<string, object> = { slack: { my_account: "UOWNER" }, discord: { my_account: "123456789012345678" }, review: { webhook_secret: "HOOK", preset: "p" }, drive_comments: {} };
const config = (on: string[]) => ({ modules: Object.fromEntries(Object.entries(ON).map(([name, settings]) => [name, { enabled: on.includes(name), settings }])) });
const TOKENS = "SLACK_BOT_TOKEN=made-up\nSLACK_APP_TOKEN=made-up\nDISCORD_BOT_TOKEN=made-up\n";
const save = (on: string[], extra: Record<string, object> = {}) => { for (const s of SIDES) { const d = new Database(join(homes[s], "state.db")), c = config(on); for (const [k, v] of Object.entries(extra)) c.modules[k]!.settings = v; d.run("pragma busy_timeout=10000"); d.run("insert or replace into kv(key, value) values('config:default', ?)", [JSON.stringify(c)]); d.close(); } };
for (const s of SIDES) { const made = await openDatabase(join(homes[s], "state.db")); await new ConfigStore(new SessionStore(made)).set(config([])); await made.close(); const v = new SecretsVault(homes[s]); v.put("HOOK", "made-up", { origin: "you" }); v.close(); }
const ports = { TypeScript: free(), Blood: free() }, origin = `http://127.0.0.1:${ports.TypeScript}`, env = { PATH: "/usr/bin:/bin", HOME: top, TMPDIR: top, TZ: "UTC" }, away = `http://127.0.0.1:${free()}`;
writeFileSync(join(top, "server.json"), JSON.stringify({ data, home: homes.TypeScript, web_root: web, origin, port: ports.TypeScript }));
const run = (name: string, command: string[], more: object) => { const log = openSync(join(top, `${name}.log`), "a"), p = Bun.spawn(command, { cwd: top, env: { ...env, ...more } as Record<string, string>, stdout: log, stderr: log }); procs.push(p); };
const stop = async () => { for (const p of procs) p.kill("SIGTERM"); await Promise.race([Promise.all(procs.map(p => p.exited)), Bun.sleep(8000)]); for (const p of procs) p.kill("SIGKILL"); await Promise.all(procs.map(p => p.exited)); procs = []; };
const sources = async (s: Side) => { const r = await fetch(`http://127.0.0.1:${ports[s]}/api/gateway/log`, { headers: s === "Blood" ? { authorization: "Bearer made-up" } : { cookie, origin } }); return r.status === 200 ? JSON.stringify((await r.json() as any).sources) : `HTTP ${r.status}`; };
const start = async (tokens: string, background = true) => {
  for (const s of SIDES) writeFileSync(join(homes[s], ".env"), tokens);
  run("portal", [process.execPath, join(checkout, "portal/server/serve.ts"), join(top, "server.json")], { NAKO_BUN_HOME: homes.TypeScript }); await until(async () => (await fetch(`${origin}/build`)).ok);
  run("gateway", [process.execPath, join(checkout, "agent/bin/nako-bun.ts"), "serve", "--port", String(free()), "--no-cron", "--no-doc-sync", "--no-mcp", "--portal-dir", data], { NAKO_BUN_HOME: homes.TypeScript });
  // With a proxy set, a missing token stops Blood. Over https it only leaves the module off, as the TypeScript does.
  run("blood", [binary], { ...(background && { NAKO_BLOOD_BACKGROUND: "1" }), ...(tokens ? { NAKO_BLOOD_SLACK_API: `${away}/slack`, NAKO_BLOOD_DISCORD_API: `${away}/discord`, NAKO_BLOOD_DISCORD_GATEWAY: `${away.replace("http", "ws")}/socket` } : { NAKO_BLOOD_HTTPS: "1" }), NAKO_BLOOD_PORT: String(ports.Blood), NAKO_BLOOD_DB: join(homes.Blood, "state.db"), NAKO_BLOOD_PORTAL_DB: join(top, "blood-portal.db"), NAKO_BLOOD_TOKEN: "made-up" });
  for (const s of SIDES) if (!await until(async () => !(await sources(s)).startsWith("HTTP"), 40_000)) throw new Error(`${s} didn't start`);
};
const expect = async (what: string, want: string[]) => {
  const label: Record<string, string> = { discord: "Discord", github: "GitHub", drive: "Google Drive", slack: "Slack" }, right = JSON.stringify(want.map(id => ({ id, label: label[id] }))), got = {} as Record<Side, string>;
  // Both look at their settings every few seconds. After that the answer has to hold.
  for (const s of SIDES) await until(async () => (got[s] = await sources(s)) === right, 15_000); await Bun.sleep(1500); for (const s of SIDES) got[s] = await sources(s);
  const ok = SIDES.every(s => got[s] === right); if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got));
};
try {
  await start(TOKENS); await expect("nothing on", []);
  for (const [name, id] of [["slack", "slack"], ["discord", "discord"], ["review", "github"], ["drive_comments", "drive"]] as const) { save([name]); await expect(`only ${name}`, [id]); }
  save(Object.keys(ON)); await expect("all four, in the order of their labels", ["discord", "github", "drive", "slack"]);
  for (const [name, left] of [["slack", ["discord", "github", "drive"]], ["discord", ["github", "drive", "slack"]], ["review", ["discord", "drive", "slack"]], ["drive_comments", ["discord", "github", "slack"]]] as const) { save(Object.keys(ON).filter(n => n !== name)); await expect(`${name} turned off`, [...left]); }
  save(Object.keys(ON), { slack: { my_account: "nobody!" } }); await expect("Slack with an account that isn't one", ["discord", "github", "drive"]);
  save(Object.keys(ON), { discord: { my_account: "x" } }); await expect("the same for Discord", ["github", "drive", "slack"]);
  save([]); await expect("all turned off again", []); await stop();
  save(Object.keys(ON)); await start(""); await expect("Slack and Discord without their tokens", ["github", "drive"]); await stop();
} catch (e) { bad++; console.log("WRONG it stopped:", String(e)); }
finally { if (bad) for (const n of ["gateway", "blood"]) try { console.log(`-- ${n}\n${readFileSync(join(top, `${n}.log`), "utf8").slice(-1800)}`); } catch { /* never started */ } await stop(); rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
