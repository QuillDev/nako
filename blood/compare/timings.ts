/**
 * The timings both servers save for the same made-up turns: a plain reply, tool calls, a failed turn, a stopped turn and a scheduled job.
 * Each has its own made-up home. Times, versions and the sizes of each server's own prompt and tool list are left out of the comparison.
 *
 * Run from blood/: bun compare/timings.ts <server binary> <TypeScript checkout> [--raw]
 * The checkout needs `bun install` in its agent/ and portal/server/.
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const raw = process.argv.includes("--raw"), [binary, checkout] = process.argv.slice(2).filter(a => a !== "--raw").map(p => resolve(p)) as [string, string], from = (path: string) => import(join(checkout, path));
const { openDatabase } = await from("agent/src/db/database.ts"), { NakoRuntime } = await from("portal/server/gateway/runtime.ts"), { createAgentFacade } = await from("portal/server/gateway/facade.ts");
const SIDES = ["TypeScript", "Blood"] as const; type Side = typeof SIDES[number];
const top = mkdtempSync(join(tmpdir(), "nako-timings-")), homes = { TypeScript: join(top, "ts"), Blood: join(top, "blood") };
const until = async <T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<T> => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) { try { const v = await f(); if (v) return v; } catch { /* not yet */ } } throw Error(`waited for ${what}`); };
let bad = 0; const held: Record<string, number> = { ts: 0, blood: 0 };

const CALLS = [{ name: "terminal", input: { command: "echo made-up; exit 3" } }, { name: "terminal", input: { command: "sleep 0.2; echo waited", timeout: 9 } }, { name: "read_file", input: { path: "/nonexistent/made-up" } }];
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req) {
  const side = new URL(req.url).pathname.startsWith("/ts/") ? "ts" : "blood", body = await req.json() as any, last = body.messages.at(-1), said = JSON.stringify(body.messages.filter((m: any) => m.role === "user" && !JSON.stringify(m).includes("tool_result")).at(-1)), done = JSON.stringify(last).includes("tool_result");
  if (JSON.stringify(body.system ?? "").includes("name chats")) return Response.json({ error: { message: "no names here" } }, { status: 400 });
  if (said.includes("zfail")) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "made-up refusal" } }, { status: 400 });
  const ev = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`, block = (index: number, content_block: object, delta: object) => ev("content_block_start", { index, content_block }) + ev("content_block_delta", { index, delta }) + ev("content_block_stop", { index });
  const start = ev("message_start", { message: { usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 1 } } });
  const end = (stop_reason: string) => ev("message_delta", { delta: { stop_reason }, usage: { output_tokens: 7 } }) + ev("message_stop", {}), headers = { "content-type": "text/event-stream" };
  if (said.includes("zstop")) return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(start + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "half a rep" } }))); held[side]!++; } }), { headers });
  if (said.includes("ztools") && !done) return new Response(start + block(0, { type: "thinking", thinking: "" }, { type: "thinking_delta", thinking: "hm, tools" }) + CALLS.map((c, i) => block(i + 1, { type: "tool_use", id: `call${i}`, name: c.name, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(c.input) })).join("") + end("tool_use"), { headers });
  return new Response(start + block(0, { type: "text", text: "" }, { type: "text_delta", text: "made-up answer" }) + end("end_turn"), { headers });
} });
const base = `http://127.0.0.1:${model.port}`, config = { model: { provider: "anthropic", default: "claude-made-up" }, terminal: { cwd: top } };
const read = (s: Side, q: string, ...a: any[]) => { const d = new Database(join(homes[s], "state.db")); try { d.run("pragma busy_timeout=10000"); return d.query(q).all(...a) as any[]; } finally { d.close(); } };
const count = (s: Side) => read(s, "select count(*) n from turn_traces")[0].n as number;

// Sizes that follow each server's own prompt and tools, and ids and times that are never the same twice.
const LOOSE = new Set(["systemChars", "tools", "historyChars", "messages"]);
// Steps of the TypeScript that Blood has no separate moment for. Each must be there, so a change in either server shows.
const THEIRS = ["r0 load session ", "r0 load session ", "r0 read chat settings ", "r0 read chat settings ", "r0 tell turn started ", "r0 wait for earlier turn "];
type Row = { turn: Record<string, unknown>; steps: string[] };
const latest = (s: Side): Row => {
  const t = read(s, "select * from turn_traces order by id desc limit 1")[0], spans = read(s, "select * from turn_spans where turn_id = ? order by seq", t.id);
  if (raw) console.log(s, JSON.stringify(t), "\n" + spans.map(x => `  ${x.seq} r${x.round} +${x.start_ms.toFixed(1)} ${x.name} ${x.duration_ms.toFixed(2)}ms x${x.count} max ${x.max_ms} ${x.attrs}`).join("\n"));
  for (const x of spans) if (!(x.start_ms >= 0 && x.duration_ms >= 0 && x.start_ms + x.duration_ms <= t.duration_ms + 5)) { bad++; console.log("WRONG a step outside its turn", s, JSON.stringify(x), t.duration_ms); }
  const { id: _i, session_id: _s, started_at: _a, duration_ms: _d, max_loop_lag_ms: _l, version, history_messages, ...turn } = t; if (!version || !history_messages !== (t.rounds === 0)) { bad++; console.log("WRONG no version or history", s, JSON.stringify(t)); }
  const steps = spans.filter(x => x.name !== "db write").map(x => { const a = x.attrs && JSON.parse(x.attrs); return `r${x.round} ${x.name} ${a ? JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => !LOOSE.has(k)))) : ""}`; }).sort();
  return { turn, steps };
};
const same = (what: string) => {
  const a = latest("TypeScript"), b = latest("Blood"), turn = Object.keys(a.turn).filter(k => JSON.stringify(a.turn[k]) !== JSON.stringify(b.turn[k])).map(k => `${k}: ${JSON.stringify(a.turn[k])} | ${JSON.stringify(b.turn[k])}`);
  const only = (x: string[], y: string[]) => { const rest = [...y]; return x.filter(l => { const i = rest.indexOf(l); if (i >= 0) rest.splice(i, 1); return i < 0; }); }, theirs = [...THEIRS, `r${a.turn.rounds} tell turn finished `], steps = [...only(theirs, a.steps).map(l => `TypeScript lacks: ${l}`), ...only(only(a.steps, theirs), b.steps).map(l => `TypeScript only: ${l}`), ...only(b.steps, a.steps).map(l => `Blood only: ${l}`)];
  const ok = !turn.length && !steps.length; if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what); for (const l of [...turn, ...steps]) console.log("      ", l.slice(0, 700));
};
let blood: Bun.Subprocess | undefined;
try {
  for (const s of SIDES) { mkdirSync(join(homes[s], "cron"), { recursive: true }); writeFileSync(join(homes[s], ".env"), "ANTHROPIC_API_KEY=sk-ant-made-up\n"); }
  const ts = new NakoRuntime({ rootHome: homes.TypeScript, database: await openDatabase(join(homes.TypeScript, "state.db")) }); await ts.config.set(config);
  ts.facade = createAgentFacade(ts, { portalApiCall: async () => [], fetch: (url: any, init: any) => { const u = new URL(String(url)); return fetch(u.hostname === "127.0.0.1" ? u : `${base}/ts${u.pathname}`, init); } });
  const other = new NakoRuntime({ rootHome: homes.Blood, database: await openDatabase(join(homes.Blood, "state.db")) }); await other.config.set(config); await other.database.close();
  const job = { id: "job1", name: "made up", prompt: "zplain job", schedule: { kind: "interval", minutes: 600 }, enabled: true, state: "scheduled", deliver: "local", next_run_at: new Date(Date.now() + 20_000).toISOString() };
  writeFileSync(join(homes.Blood, "cron/jobs.json"), JSON.stringify({ jobs: [job] }));
  const spare = Bun.serve({ port: 0, fetch: () => new Response() }), port = spare.port!; await spare.stop(true); const log = openSync(join(top, "log"), "a"), auth = { authorization: "Bearer made-up" };
  blood = Bun.spawn([binary], { cwd: top, stdout: log, stderr: log, env: { PATH: "/usr/bin:/bin", HOME: top, NAKO_DRAIN_TIMEOUT_S: "0", NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_CRON: "1", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(homes.Blood, "state.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: `${base}/blood` } });
  const api = (path: string, init: object = {}) => fetch(`http://127.0.0.1:${port}/api/${path}`, { headers: auth, ...init }); await until("Blood", async () => (await api("me")).ok);
  const send = async (text: string) => { const f = new FormData(); f.set("text", text); return (await (await api("sessions", { method: "POST", body: f })).json() as any).session as string; };
  const inbound = (text: string, chatId: string) => ts.handleInbound({ platform: "portal", chatId, userId: "owner", sender: { type: "user", id: "owner" }, text }).catch(() => undefined);
  let n = 0;
  const turn = async (what: string, text: string, stop = false) => {
    const before = SIDES.map(count), chat = `chat${++n}`, theirs = inbound(text, chat), mine = await send(text);
    if (stop) { await until("both to stream", () => held.ts && held.blood); await Bun.sleep(200); const row = read("TypeScript", "select id from sessions where chat_id = ?", chat)[0]; void row; await inbound("/stop", chat); await api(`sessions/${mine}/stop`, { method: "POST" }); }
    await theirs; await until(what, () => SIDES.every((s, i) => count(s) > before[i]!)); await Bun.sleep(200); same(what); return mine;
  };
  const plain = await turn("a plain reply", "zplain hello"); await turn("tool calls, one of them failing and one waiting", "ztools please"); await turn("a failed turn", "zfail please"); await turn("a stopped turn", "zstop please", true);
  const jobs = () => read("Blood", "select count(*) n from turn_traces where source = 'cron'")[0].n; await until("the job", jobs, 75_000);
  await ts.handleInbound({ platform: "cron", chatId: `job1:${Date.now()}`, sender: { type: "cron", id: "job1" }, title: "made up", text: "zplain job" }); await Bun.sleep(300); same("a scheduled job");
  // A turn whose timings can't be saved still answers. The table is put back after.
  { const d = new Database(join(homes.Blood, "state.db")); d.run("pragma busy_timeout=10000"); d.run("alter table turn_spans rename to turn_spans_away");
    const chat = await send("zplain unsaved"), ended = () => (read("Blood", "select content from messages where session_id = ? and role = 'assistant'", chat)[0]?.content === "made-up answer"); await until("the answer without timings", ended); await until("the log line", () => readFileSync(join(top, "log"), "utf8").includes("trace: couldn't save a turn's timing"));
    const part = read("Blood", "select count(*) n from turn_traces where session_id = ?", chat)[0].n, up = !(await (await api(`sessions/${chat}`)).json() as any).running; d.run("alter table turn_spans_away rename to turn_spans"); d.close(); if (part || !up) { bad++; console.log("WRONG a failed save", part, up); } else console.log("ok    a failed save costs the turn nothing and leaves no half row"); }
  // Blood's own page and the TypeScript's command read what Blood saved.
  const page = await (await api(`timings?session=${plain}`)).json() as any, one = page.turns?.[0], line = one && await (await api(`timings/${one.id}`)).json() as any; if (!(one?.rounds === 1 && line?.steps?.length)) { bad++; console.log("WRONG the timings page", JSON.stringify([page, line]).slice(0, 900)); } else console.log("ok    the timings page shows it");
  const cli = Bun.spawnSync([process.execPath, join(checkout, "agent/bin/nako-bun.ts"), "trace", "report"], { cwd: top, env: { PATH: "/usr/bin:/bin", HOME: top, NAKO_BUN_HOME: homes.Blood } }), said = cli.stdout.toString() + cli.stderr.toString(); if (raw) console.log(said);
  if (cli.exitCode || !said.includes("5 turns")) { bad++; console.log("WRONG nako trace report", said.slice(0, 900)); } else console.log("ok    nako trace reads Blood's turns");
} catch (e) { bad++; console.log("WRONG it stopped:", String((e as Error).stack ?? e)); }
finally { if (bad) console.log(readFileSync(join(top, "log"), "utf8").slice(-2000)); blood?.kill("SIGTERM"); await blood?.exited; rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
