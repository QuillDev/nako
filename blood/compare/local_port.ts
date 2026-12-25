/**
 * Asks every route of the private local port the same on the TypeScript and on Blood, each on its own made-up home with the same chats.
 *
 * Run from blood/: bun compare/local_port.ts <server binary> <TypeScript checkout> [--raw]
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const raw = process.argv.includes("--raw"), [binary, checkout] = process.argv.slice(2).filter(a => a !== "--raw").map(p => resolve(p)) as [string, string];
const from = (path: string) => import(join(checkout, path));
const { openDatabase } = await from("agent/src/db/database.ts"), { SessionStore } = await from("agent/src/db/sessions.ts"), { ConfigStore } = await from("agent/src/db/config.ts"), { Store } = await from("portal/server/store/store.ts");
const SIDES = ["TypeScript", "Blood"] as const; type Side = typeof SIDES[number];
const top = mkdtempSync(join(tmpdir(), "nlp-")), web = join(top, "web"), work = join(top, "work"), bin = join(top, "bin");
const homes = { TypeScript: join(top, "ts"), Blood: join(top, "blood") }, datas = { TypeScript: join(top, "tsp"), Blood: join(top, "bloodp") };
const until = async <T>(f: () => T | Promise<T>, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { try { const v = await f(); if (v) return v; } catch { /* not yet */ } } return undefined; };
const free = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };
let bad = 0;
for (const d of [web, work, bin, ...Object.values(homes), ...Object.values(datas)]) mkdirSync(d, { recursive: true, mode: 0o700 });
writeFileSync(join(web, "index.html"), "x");
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch: async req => {
  if ((await req.text()).includes("take long")) await Bun.sleep(8000);
  return new Response([{ delta: { content: "noted" } }, { delta: {}, finish_reason: "stop" }].map(c => `data: ${JSON.stringify({ choices: [{ index: 0, ...c }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
} });
const config = { model: { provider: "local", default: "fake", base_url: `http://127.0.0.1:${model.port}/v1`, api_key: "made-up" } };
const db = {} as Record<Side, Database>, key = new Uint8Array([1, 2, 3]);
for (const s of SIDES) {
  const made = await openDatabase(join(homes[s], "state.db")); await new ConfigStore(new SessionStore(made)).set(config); await made.close();
  db[s] = new Database(join(homes[s], "state.db")); db[s].run("pragma busy_timeout=10000");
  for (const [id, title] of [["one", "First"], ["two", "Second"], ["three", "Third"]]) {
    db[s].run("insert into sessions(id, source, user_id, chat_id, chat_type, title, started_at, last_activity_at, account_id, profile_name, message_count) values(?, 'portal', 'owner', ?, 'dm', ?, 1, 1, 'default', 'default', 2)", [id, `chat-${id}`, title]);
    for (const [role, text] of [["user", `ask ${id}`], ["assistant", `answer ${id}`]]) db[s].run("insert into messages(session_id, role, content, timestamp) values(?, ?, ?, 1)", [id, role, text]);
  }
  const logins = new Store(join(datas[s], "portal.db")); logins.addCredential(key, new Uint8Array([4]), 0, "test"); logins.close();
  const d = new Database(join(datas[s], "portal.db")); d.run("insert into members(profile, name, role, status) values('ann', 'Ann', 'user', 'active'), ('bob', 'Bob', 'user', 'revoked')"); d.close();
  writeFileSync(join(datas[s], "local-token"), "made-up\n", { mode: 0o600 });
}
let main = free(); while (await Promise.resolve().then(() => { try { Bun.serve({ port: main + 1, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true); return false; } catch { return true; } })) main = free();
const ports = { TypeScript: main + 1, Blood: free() }, env = { PATH: `${bin}:/usr/bin:/bin`, HOME: top, TMPDIR: top, TZ: "UTC" }, all: Bun.Subprocess[] = [];
const start = (name: string, command: string[], more: object) => { const log = openSync(join(top, `${name}.log`), "a"); all.push(Bun.spawn(command, { cwd: work, env: { ...env, ...more } as Record<string, string>, stdout: log, stderr: log })); };
writeFileSync(join(top, "server.json"), JSON.stringify({ data: datas.TypeScript, home: homes.TypeScript, web_root: web, origin: `http://127.0.0.1:${main}`, port: main }));
type Got = { status: number; type: string | null; v: any };
const ask = async (s: Side, method: string, path: string, body?: unknown, token: string | null = "made-up"): Promise<Got> => {
  const r = await fetch(`http://127.0.0.1:${ports[s]}${path}`, { method, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const said = await r.text(); let v: any = said; try { v = JSON.parse(said); } catch { /* plain words */ } return { status: r.status, type: r.headers.get("content-type"), v };
};
// Ids and times each server makes itself read as their kind.
const made = new Map<string, string>();
const plain = (v: any): any => typeof v === "string" ? (made.get(v) ?? [...made].reduce((t, [id, name]) => t.replaceAll(id, name), v).replace(/\d{8}_\d{6}_[0-9a-f]{8}/g, "<session>").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")) : Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1).map(([k, x]) => [k, typeof x === "number" && x > 1e9 ? "<time>" : plain(x)])) : v;
/** Blood answers these differently on purpose: it has a health check, words broken JSON its own way, and runs its own agent. */
const KNOWN = ["GET /health", 'POST /presets "{"', "GET /gateway"];
const both = async (what: string, f: (s: Side) => Promise<unknown>) => {
  const got = {} as Record<Side, any>; for (const s of SIDES) got[s] = await f(s);
  const same = JSON.stringify(plain(got.TypeScript)) === JSON.stringify(plain(got.Blood)); const known = !same && KNOWN.includes(what); if (!same && !known) bad++;
  console.log(same ? "ok   " : known ? "known" : "DIFF ", what); if (!same || raw) for (const s of SIDES) console.log(`   ${s.padEnd(10)}`, JSON.stringify(plain(got[s])).slice(0, 900)); return got;
};
const route = (method: string, path: string, body?: unknown, token?: string | null) => both(`${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body).slice(0, 120)}`}${token === undefined ? "" : ` token ${token}`}`, s => ask(s, method, path, body, token));
const idle = (s: Side) => until(async () => { const n = (db[s].query("select count(*) n from messages where role='user' and active=1").get() as any).n; await Bun.sleep(900); return n === (db[s].query("select count(*) n from messages where role='user' and active=1").get() as any).n; });
try {
  start("portal", [process.execPath, join(checkout, "portal/server/serve.ts"), join(top, "server.json")], { NAKO_BUN_HOME: homes.TypeScript }); await until(async () => (await fetch(`http://127.0.0.1:${main}/build`)).ok);
  start("gateway", [process.execPath, join(checkout, "agent/bin/nako-bun.ts"), "serve", "--port", String(free()), "--no-cron", "--no-doc-sync", "--no-discord", "--no-slack", "--no-mcp", "--portal-dir", datas.TypeScript], { NAKO_BUN_HOME: homes.TypeScript });
  start("blood", [binary], { NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_PORT: String(free()), NAKO_BLOOD_LOCAL_PORT: String(ports.Blood), NAKO_BLOOD_DB: join(homes.Blood, "state.db"), NAKO_BLOOD_PORTAL_DB: join(datas.Blood, "portal.db"), NAKO_BLOOD_TOKEN: "main", NAKO_BLOOD_PROVIDER_PROXY: `http://127.0.0.1:${model.port}` });
  for (const s of SIDES) if (!await until(async () => (await ask(s, "GET", "/groups")).status === 200 && (await ask(s, "GET", "/sessions/one")).v.gateway === true, 40_000)) throw new Error(`${s} didn't start`);

  for (const token of [null, "wrong"]) for (const path of ["/groups", "/nowhere"]) await route("GET", path, undefined, token);
  await route("GET", "/nowhere"); await route("PUT", "/groups", {}); await route("HEAD", "/groups"); await route("GET", "/health");
  await route("GET", "/presets"); await route("POST", "/presets", { action: "jump" }); await route("POST", "/presets", "{");
  for (const pick of [{ provider: "local", model: "fake", effort: "low" }, { provider: "local", model: "fake" }, undefined]) await both(`POST /presets create with ${JSON.stringify(pick)}`, async s => { const r = await ask(s, "POST", "/presets", { action: "create", name: pick?.effort ? "Quick" : "Bare", pick }); if (Array.isArray(r.v)) for (const p of r.v) made.set(p.id, `<preset ${p.name}>`); return r; });
  await route("GET", "/presets"); await route("POST", "/presets", { action: "edit", preset: "Quick", name: "Quicker", instructions: "be brief" }); await route("POST", "/presets", { action: "edit", preset: "none" });
  const ids = {} as Record<Side, string>;
  await route("POST", "/sessions", { text: "hi" }); await route("POST", "/sessions", { text: " ", preset: "Quicker" }); await route("POST", "/sessions", { text: "hi", preset: "none" }); await route("POST", "/sessions", { text: "hi", preset: "Quicker", extra: 1 });
  await both("POST /sessions starts a thread", async s => { const r = await ask(s, "POST", "/sessions", { text: "hello there", preset: "Quicker", title: "Made here", from: "one" }); ids[s] = r.v.session; await until(() => (db[s].query("select count(*) n from messages where session_id=? and role='assistant'").get(ids[s]) as any).n > 0); await idle(s); return r; });
  await both("GET /sessions/{new}", s => ask(s, "GET", `/sessions/${ids[s]}?last=50&tools=5`));
  for (const q of ["", "?last=1", "?last=x", "?last=1.5", "?tools=3", "?last=0", "?last=999"]) await route("GET", `/sessions/one${q}`);
  await route("GET", "/sessions/none"); await route("GET", "/sessions/bad%20id"); await route("POST", "/sessions/one/messages", {}); await route("POST", "/sessions/none/messages", { text: "hi" }); await route("POST", "/sessions/one/messages", { text: 5 }); for (const s of SIDES) await idle(s);
  await both("POST messages, then stop", async s => { const sent = await ask(s, "POST", "/sessions/two/messages", { text: "take long", from: "one" }); await Bun.sleep(1500); const running = (await ask(s, "GET", "/sessions/two?last=1")).v.running, stopped = await ask(s, "POST", "/sessions/two/stop", {}); await Bun.sleep(1500); return [sent, running, stopped, (await ask(s, "GET", "/sessions/two?last=2")).v]; });
  await route("POST", "/sessions/one/stop", {}); await route("POST", "/sessions/one/stop"); await route("POST", "/sessions/none/stop", {});
  await route("POST", "/sessions/one/handoff", {}); await route("POST", "/sessions/none/handoff", {});
  for (const body of [{ task_state: "running", summary: "half done", links: [{ url: "https://example.test/a", label: "A" }] }, { summary: "x".repeat(5000) }, { task_state: "odd" }, { links: "no" }, {}]) await route("POST", "/sessions/one/meta", body);
  await route("POST", "/sessions/none/meta", { summary: "x" });
  await route("GET", "/sessions/one/prs"); for (const body of [{ repo: "made/up", number: 7, title: "T", state: "OPEN" }, { url: "https://github.com/made/up/pull/8" }, { repo: "bad", number: 1 }, { repo: "made/up", number: 0 }]) await route("POST", "/sessions/one/prs", body);
  await route("GET", "/sessions/one/prs"); await route("DELETE", "/sessions/one/prs/made/up/7"); await route("DELETE", "/sessions/one/prs/made/up/7"); await route("DELETE", "/sessions/one/prs/made/up/x");
  const gs = {} as Record<Side, string>; await route("GET", "/groups"); await route("POST", "/groups", {}); await route("POST", "/groups", { name: "Crates", color: "puce" });
  await both("POST /groups makes one", async s => { const r = await ask(s, "POST", "/groups", { name: "Crates", goal: "ship them", sessions: ["one"], lead_session: "one" }), list = (await ask(s, "GET", "/groups")).v; gs[s] = r.v.id ?? r.v.group?.id ?? (list.groups ?? list)[0]?.id; made.set(gs[s], "<group>"); return r; });
  await route("POST", "/groups", { name: "Crates" });
  const g = (method: string, path: string, body?: unknown) => both(`${method} /groups/{group}${path}${body ? ` ${JSON.stringify(body)}` : ""}`, s => ask(s, method, `/groups/${gs[s]}${path}`, body));
  await g("GET", ""); await g("GET", "/overview"); await both("POST /sessions/two/group", s => ask(s, "POST", "/sessions/two/group", { group: gs[s] })); await route("POST", "/sessions/two/group", { group: "none" });
  await g("POST", "", { name: "Boxes", goal: "again", color: "red" }); await g("POST", "", { name: "" }); await g("POST", "/broadcast", {}); await g("POST", "/broadcast", { text: "hello all", from: "one" }); for (const s of SIDES) await idle(s);
  await g("POST", "/spawn", {}); await g("POST", "/spawn", { text: "group work", preset: "Quicker", title: "Helper", from: "one" }); for (const s of SIDES) await idle(s);
  await g("GET", "/overview"); await g("POST", "/archive-idle", {}); await both("POST /sessions/two/group leaves", s => ask(s, "POST", "/sessions/two/group", { group: null })); await g("POST", "/remove", {}); await g("GET", ""); await route("GET", "/groups/none/overview");
  for (const q of ["", "?refresh=0", "?refresh=false", "?timeout_ms=200", "?timeout_ms=x"]) await route("GET", `/location${q}`);
  await route("GET", "/team-members"); await route("GET", "/wake"); await route("POST", "/wake", {}); await route("POST", "/wake", { title: "" });
  for (const body of [{}, { wav: "***" }, { wav: "" }, { wav: Buffer.from("not sound").toString("base64") }, { wav: "A".repeat(1_000_004) }]) await route("POST", "/dictation/transcribe", body);
  await route("POST", "/presets", { action: "remove", preset: "Quicker" }); await route("GET", "/gateway");
} catch (e) { bad++; console.log("DIFF  it stopped:", String(e), ["portal", "gateway", "blood"].map(n => { try { return `-- ${n}\n${readFileSync(join(top, `${n}.log`), "utf8").slice(-1500)}`; } catch { return n; } }).join("\n")); }
finally { for (const p of all) p.kill("SIGTERM"); await Promise.race([Promise.all(all.map(p => p.exited)), Bun.sleep(8000)]); for (const p of all) p.kill("SIGKILL"); model.stop(true); rmSync(top, { recursive: true, force: true }); }
console.log(bad, "different"); process.exit(bad ? 1 : 0);
