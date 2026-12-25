/**
 * The ERP's document sync and its MCP server are both refused the same saved login at the same moment. Its renewal token works once.
 * Everything is made up and on this machine: bun compare/erp_together.ts <server binary> <TypeScript checkout>, after `bun install` in the checkout's agent/.
 */
import "./offline.ts";
import { Database } from "bun:sqlite"; import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { createServer } from "node:net"; import { tmpdir } from "node:os"; import { join, resolve } from "node:path";
if (process.argv.length < 4) { console.log("bun compare/erp_together.ts <server binary> <TypeScript checkout>"); process.exit(2); }
const { openDatabase } = await import(resolve(process.argv[3]!) + "/agent/src/db/database.ts");
const TOP = mkdtempSync(join(tmpdir(), "nako-erptogether-")), H = TOP + "/home", B = TOP + "/store", D = H + "/mcp-tokens"; mkdirSync(H, { mode: 0o700 }); mkdirSync(D, { mode: 0o700 });
let bad = 0; const must = (w: string, yes: any, more: any = "") => { if (!yes) bad++; console.log(yes ? "ok   " : "WRONG", w, yes ? "" : JSON.stringify(more)?.slice(0, 1200)); };
let n = 0, valid = "madeup-first", refresh = "madeup-first", gate: { sync: boolean; mcp: boolean; open: PromiseWithResolvers<void> } | null = null; const renewals: string[] = [], met: boolean[] = [];
/** A refused read or tool call waits here for the other one, so both are turned down together. */
const refused = async (who: "sync" | "mcp") => { const g = gate; if (g) { g[who] = true; if (g.sync && g.mcp) g.open.resolve(); await Promise.race([g.open.promise, Bun.sleep(40_000)]); met.push(g.sync && g.mcp); } return new Response("no", { status: 401 }); };
const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 120, async fetch(q) {
  const p = new URL(q.url).pathname;
  if (p === "/oauth/token") { const f = new URLSearchParams(await q.text()), given = f.get("refresh_token")!; renewals.push(given); await Bun.sleep(400); if (given !== refresh) return Response.json({ error: "invalid_grant" }, { status: 400 }); valid = refresh = `madeup-new-${++n}`; return Response.json({ access_token: valid, refresh_token: valid, token_type: "Bearer", expires_in: 3600 }); }
  if (p === "/erp-context") return q.headers.get("cookie") === "erp-session=" + valid ? Response.json({ data: [], pageInfo: { hasNextPage: false } }) : refused("sync");
  if (p === "/erp-gpt/mcp") {
    if (q.method !== "POST") return new Response("no", { status: 405 }); const m = await q.json() as any; if (q.headers.get("authorization") !== "Bearer " + valid) return m.method === "tools/call" ? refused("mcp") : new Response("no", { status: 401 });
    if (m.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "erp", version: "1" } } : m.method === "tools/list" ? { tools: [{ name: "whoami", description: "made up", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "the pretend ERP answered" }] } });
  }
  const b = await q.json() as any, asks = b.messages?.at(-1)?.role === "user" && !JSON.stringify(b).includes("You name chats for a sidebar");
  const d = asks ? { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "mcp__erp__whoami", arguments: "{}" } }] } : { content: "Done" };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: asks ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
} });
const base = `http://127.0.0.1:${fake.port}`, F = D + "/erp.json";
writeFileSync(F, JSON.stringify({ access_token: valid, refresh_token: refresh, token_type: "Bearer" }), { mode: 0o600 }); writeFileSync(D + "/erp.meta.json", JSON.stringify({ issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/oauth/token", response_types_supported: ["code"] })); writeFileSync(D + "/erp.client.json", JSON.stringify({ client_id: "made-up-client", token_endpoint_auth_method: "none" }));
await (await openDatabase(H + "/nako.db")).close(); const db = new Database(H + "/nako.db"); db.run("pragma busy_timeout=5000");
db.query("insert or replace into kv (key,value) values ('config:default',?)").run(JSON.stringify({ mcp_servers: { "erp": { url: base + "/erp-gpt/mcp", auth: "oauth", deferred: false, timeout: 90 } }, modules: { erp: { enabled: true, settings: { api_url: base, session_cookie: "erp-session", interval_seconds: 15 } } } }));
const port = await new Promise<number>(r => { const s = createServer().listen(0, "127.0.0.1", () => { const k = (s.address() as any).port; s.close(() => r(k)); }); });
const proc = Bun.spawn([resolve(process.argv[2]!)], { env: { PATH: "/usr/bin:/bin", HOME: H, TMPDIR: TOP, NAKO_DOC_STORE: B, NAKO_BLOOD_PORT: `${port}`, NAKO_BLOOD_DB: H + "/nako.db", NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_MODEL_URL: base, NAKO_BLOOD_MODEL: "m" }, stdout: "ignore", stderr: Bun.file(TOP + "/log") });
const logs = () => existsSync(B + "/sync.log") ? readFileSync(B + "/sync.log", "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
const until = async (f: () => any, ms = 60_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(50); return f(); };
const answers = () => (db.query("select content c from messages where role='tool' order by id").all() as any[]).map(r => String(r.c));
const ask = async () => { const f = new FormData(); f.set("text", "who am i"); await fetch(`http://127.0.0.1:${port}/api/sessions`, { method: "POST", headers: { authorization: "Bearer made-up" }, body: f }); };
try {
  await until(() => logs().length > 0); must("the sync reads with the saved login", logs()[0] && !logs()[0].errors.length && !renewals.length, [logs(), renewals]);
  await ask(); await until(() => answers().length > 0); must("so does the MCP server's tool", answers()[0]?.includes("the pretend ERP answered") && !renewals.length, [answers(), renewals]);
  for (let round = 1; round <= 3; round++) {
    const passes = logs().length, said = answers().length, before = renewals.length, was = valid; gate = { sync: false, mcp: false, open: Promise.withResolvers<void>() }; met.length = 0; valid = "ended";
    await ask(); await until(() => logs().length > passes && answers().length > said, 90_000); const g = gate; gate = null;
    must(`round ${round}: both were refused at the same moment`, g.sync && g.mcp && met.length === 2 && met.every(Boolean), [g.sync, g.mcp, met]);
    must(`round ${round}: the login was renewed once, and both went on`, renewals.length === before + 1 && renewals.at(-1) === was && !logs().at(-1).errors.length && answers().at(-1)!.includes("the pretend ERP answered"), [renewals, logs().at(-1), answers().at(-1)]);
    const kept = JSON.parse(readFileSync(F, "utf8")); must(`round ${round}: the new login is the one saved`, kept.access_token === valid && kept.refresh_token === valid, [kept, valid]);
  }
} catch (e) { bad++; console.log("WRONG crashed", e); }
proc.kill("SIGTERM"); console.log("stopped", await proc.exited, readFileSync(TOP + "/log", "utf8").slice(-600)); fake.stop(true); db.close(); rmSync(TOP, { recursive: true, force: true }); console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
