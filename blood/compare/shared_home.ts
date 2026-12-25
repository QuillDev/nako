/**
 * Runs the real TypeScript Portal and gateway beside a built Blood server on one made-up home, both with NAKO_SHARED_HOME=1, and checks that a chat
 * never has two turns at once and that each server's stop, send-now, delete and settings edits hold for the other.
 *
 * Run from blood/: bun compare/shared_home.ts <server binary> <TypeScript checkout>
 * The checkout is one whose TypeScript knows NAKO_SHARED_HOME, after `bun install` in its agent/ and portal/server/.
 * Every message, login and model here is made up. `agy` is a fake, and the servers' PATH can't reach a real one.
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [binary, checkout] = process.argv.slice(2).map(p => resolve(p));
if (!binary || !checkout) { console.log("bun compare/shared_home.ts <server binary> <TypeScript checkout>"); process.exit(2); }
const { openDatabase } = await import(join(checkout, "agent/src/db/database.ts")), { SessionStore } = await import(join(checkout, "agent/src/db/sessions.ts"));
const { ConfigStore } = await import(join(checkout, "agent/src/db/config.ts")), { Store } = await import(join(checkout, "portal/server/store/store.ts")), { SecretsVault } = await import(join(checkout, "agent/src/vault/vault.ts"));

const AGY = `#!/usr/bin/python3 -I
import json, sys, threading, time
lock = threading.Lock(); answers = {}; busy = []
def say(v):
    with lock: sys.stdout.write(json.dumps(v) + "\\n"); sys.stdout.flush()
def text(t): say({"method": "session/update", "params": {"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": t}}}})
def turn(id, said):
    text("Working. ")
    if "ASK" in said:
        say({"id": 70, "method": "session/request_permission", "params": {"sessionId": "s", "toolCall": {"title": "shell", "kind": "execute", "rawInput": {"command": "rm made-up"}}, "options": [{"kind": o, "optionId": "o-" + o} for o in ("allow_once", "reject_once")]}})
        while 70 not in answers: time.sleep(.05)
        text(answers[70]["outcome"].get("optionId", "none"))
    else: time.sleep(4); text("done")
    busy.clear(); say({"id": id, "result": {"stopReason": "end_turn"}})
for line in sys.stdin:
    m = json.loads(line); id = m.get("id"); how = m.get("method")
    if how == "initialize": say({"id": id, "result": {"agentInfo": {"name": "Antigravity ACP Server", "version": "1.5.31"}, "agentCapabilities": {"promptCapabilities": {"image": True}, "_meta": {"antigravity": {"systemPrompt": {"append": True}}}}}})
    elif how == "session/new": say({"id": id, "result": {"sessionId": "s", "models": {"currentModelId": "gem"}}})
    elif how == "session/set_model": say({"id": id, "result": {}})
    elif how == "session/prompt":
        if busy: text("steered. "); say({"id": id, "result": {"stopReason": "end_turn"}})
        else: busy.append(id); threading.Thread(target=turn, args=(id, json.dumps(m["params"]["prompt"][-1])), daemon=True).start()
    elif how is None and id is not None: answers[id] = m.get("result")
`;

/** An MCP server that writes down its process and the server that started it. Its one tool takes 4 s. */
const MCP = `import json, os, sys, time
open(sys.argv[1], "a").write(f"{sys.argv[2]} {os.getpid()} {os.getppid()}\\n")
for line in sys.stdin:
    m = json.loads(line); id = m.get("id"); how = m.get("method")
    if how == "initialize": r = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "made-up", "version": "1"}}
    elif how == "tools/list": r = {"tools": [{"name": "wait", "description": "Waits", "inputSchema": {"type": "object", "properties": {}}}]}
    elif how == "tools/call": time.sleep(4); r = {"content": [{"type": "text", "text": "waited to the end"}]}
    else: r = {}
    if id is not None: print(json.dumps({"jsonrpc": "2.0", "id": id, "result": r}), flush=True)
`;

/** Both `claude` and `agy` for the usage page. A question notes the login folder it uses, then takes 3 s. */
const USAGE = `#!/usr/bin/python3 -I
import json, os, sys, time
if "--version" in sys.argv: print("1.5.32"); sys.exit()
if "login" in sys.argv: print("ann@example.test"); sys.exit()
folder = os.environ.get("CLAUDE_CONFIG_DIR") or os.environ["HOME"]; open(folder + ".asked", "w").close(); time.sleep(3)
if "usage" in sys.argv: print("{}")
else: print(json.dumps({"type": "control_response", "response": {"request_id": json.loads(sys.stdin.readline())["request_id"], "response": {"rate_limits": {"five_hour": {"utilization": 5}}}}}))
open(folder + ".answered", "w").close()
`;

type Side = "TypeScript" | "Blood";
const SIDES = ["TypeScript", "Blood"] as const, other = (side: Side): Side => side === "Blood" ? "TypeScript" : "Blood";
let bad = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1500)); };
const until = async <T>(f: () => T | Promise<T>, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { try { const v = await f(); if (v) return v; } catch { /* not up yet */ } } return undefined; };
/** Below the range the system hands out by itself, and never the same one twice, since the homes start side by side. */
const given = new Set<number>();
const freePort = (): number => {
  const port = 20_000 + Math.floor(Math.random() * 12_000); if (given.has(port)) return freePort();
  given.add(port); try { Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true); return port; } catch { return freePort(); }
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const reply = (side: Side) => `assistant:${side} reply`;

/** Every process started here, so one that a failed start left behind is stopped too. */
const spawned: Bun.Subprocess[] = [];
const end = async (all: Bun.Subprocess[]) => { for (const p of all) p.kill("SIGTERM"); await Promise.race([Promise.all(all.map(p => p.exited)), Bun.sleep(10_000)]); for (const p of all) p.kill("SIGKILL"); };

/** Both servers on a new home. `shared` is the TypeScript's setting; Blood's is always on. */
async function pair({ shared = true, agy = false, handoff = true, mcp = false, usage = false } = {}) {
  const top = mkdtempSync(join(tmpdir(), "nako-shared-home-")), home = join(top, "home"), data = join(top, "portal"), web = join(top, "web"), work = join(top, "work"), bin = join(top, "bin");
  for (const dir of [home, data, web, work, bin]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(web, "index.html"), "x"); writeFileSync(join(data, "local-token"), "made-up\n", { mode: 0o600 }); writeFileSync(join(bin, "agy"), usage ? USAGE : AGY, { mode: 0o755 }); if (usage) writeFileSync(join(bin, "claude"), USAGE, { mode: 0o755 });
  const PATH = `${bin}:/usr/bin:/bin`; if (Bun.which("agy", { PATH }) !== join(bin, "agy") || Bun.which("claude", { PATH }) !== (usage ? join(bin, "claude") : null)) throw new Error("a real agy or claude is reachable");
  const turns: { by: string; from: number; to: number }[] = [], speed = { ms: 900 };
  const model = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req) {
    if (req.method !== "POST") return Response.json({ data: [{ id: "fake" }] });
    const by = new URL(req.url).pathname.split("/")[1]!, sent = await req.text(), naming = sent.includes("<chat>"), last = JSON.parse(sent).messages?.at(-1), turn = { by, from: Date.now(), to: Infinity };
    if (!naming) { turns.push(turn); await Bun.sleep(speed.ms); turn.to = Date.now(); }
    const tool = !naming && last.role === "user" && JSON.stringify(last.content).includes("USE THE TOOL"), secret = !naming && last.role === "user" && JSON.stringify(last.content).includes("NEED A KEY"), waited = last?.role === "tool" ? JSON.stringify(last.content).includes("waited to the end") ? " after the tool" : ` after ${JSON.stringify(last.content)}` : "";
    const call = { index: 0, id: "call-1", type: "function", function: { name: "tool_call", arguments: JSON.stringify({ calls: [{ name: "mcp__slow__wait", arguments: {} }] }) } };
    if (secret) Object.assign(call.function, { name: "secret_request", arguments: JSON.stringify({ name: "SHARED_KEY", note: by }) });
    return new Response([{ delta: tool || secret ? { tool_calls: [call] } : { content: `${by} reply${waited}` } }, { delta: {}, finish_reason: tool || secret ? "tool_calls" : "stop" }].map(c => `data: ${JSON.stringify({ choices: [{ index: 0, ...c }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const modelUrl = (side: Side) => `http://127.0.0.1:${model.port}/${side}/v1`;
  const made = await openDatabase(join(home, "state.db"));
  await new ConfigStore(new SessionStore(made)).set({ compression: { handoff }, model: agy ? { provider: "antigravity", default: "gem" } : { provider: "local", default: "fake", base_url: modelUrl("TypeScript"), api_key: "made-up" } }); await made.close();
  const key = new Uint8Array([1, 2, 3]), logins = new Store(join(data, "portal.db")); logins.addCredential(key, new Uint8Array([4]), 0, "test"); const cookie = `portal=${logins.startLogin(key)}`; logins.close();

  const ports = { TypeScript: freePort(), Blood: freePort() }, origin = `http://127.0.0.1:${ports.TypeScript}`, env = { PATH, HOME: top, TMPDIR: tmpdir(), NAKO_BUN_HOME: home }, setting = { NAKO_SHARED_HOME: "1" };
  writeFileSync(join(top, "server.json"), JSON.stringify({ data, home, web_root: web, origin, port: ports.TypeScript }));
  const start = (name: string, command: string[], more: object) => { const log = openSync(join(top, `${name}.log`), "a"); const p = Bun.spawn(command, { cwd: work, env: { ...env, ...more } as Record<string, string>, stdout: log, stderr: log }); spawned.push(p); return p; };
  const startPortal = () => start("portal", [process.execPath, join(checkout!, "portal/server/serve.ts"), join(top, "server.json")], {});
  let portal = startPortal();
  await until(async () => (await fetch(`${origin}/build`)).ok);
  const processes = {
    TypeScript: start("gateway", [process.execPath, join(checkout!, "agent/bin/nako-bun.ts"), "serve", "--port", String(freePort()), "--no-cron", "--no-doc-sync", "--no-discord", "--no-slack", ...(mcp ? [] : ["--no-mcp"]), "--portal-dir", data], shared ? setting : {}),
    Blood: start("blood", [binary!], { ...setting, NAKO_BLOOD_PORT: String(ports.Blood), NAKO_BLOOD_DB: join(home, "state.db"), NAKO_BLOOD_PORTAL_DB: join(top, "blood-portal.db"), NAKO_BLOOD_TOKEN: "made-up", ...(agy ? {} : { NAKO_BLOOD_MODEL_URL: modelUrl("Blood"), NAKO_BLOOD_MODEL: "fake" }) }),
  };
  const api = async (side: Side, path: string, body?: Record<string, unknown>, login?: string) => {
    const form = body?.text !== undefined && /\/(sessions|messages)$/.test(path), headers: Record<string, string> = login ? { cookie: login, origin: `http://127.0.0.1:${ports[side]}` } : side === "Blood" ? { authorization: "Bearer made-up" } : { cookie, origin };
    let sent: FormData | string | undefined; if (form) { sent = new FormData(); for (const [k, v] of Object.entries(body!)) sent.set(k, String(v)); } else if (body) { sent = JSON.stringify(body); headers["content-type"] = "application/json"; }
    const r = await fetch(`http://127.0.0.1:${ports[side]}/api${path}`, { method: body ? "POST" : "GET", headers, body: sent }), said = await r.text();
    let v: any = said; try { v = JSON.parse(said); } catch { /* plain words */ } return { status: r.status, v };
  };
  const up = await until(async () => (await api("Blood", "/me")).status === 200 && (await api("TypeScript", "/sessions")).status === 200, 40_000);
  const db = new Database(join(home, "state.db")); db.run("pragma busy_timeout=10000");
  const claims = () => (db.query("select count(*) n from kv where key like 'turn-claim:%'").get() as { n: number }).n;
  /** What the chat's live thread shows, oldest first. */
  const rows = (id: string) => (db.query("select m.role, coalesce(m.content, '') content from messages m join sessions s on s.id=m.session_id where s.chat_id=(select chat_id from sessions where id=?) and s.ended_at is null and m.active=1 order by m.id").all(id) as { role: string; content: string }[]).map(r => `${r.role}:${r.content.slice(0, 60)}`);
  const pairOf = {
    top, home, api, claims, rows, turns, speed, db, processes,
    say: (side: Side, id: string, text: string) => api(side, `/sessions/${id}/messages`, { text }),
    /** The approval one server's Portal shows in a chat. */
    shown: (side: Side, id: string) => until(async () => (await api(side, `/sessions/${id}`)).v.requests?.[0], 6000),
    restartPortal: async () => { portal.kill("SIGTERM"); await portal.exited; portal = startPortal(); await until(async () => (await api("TypeScript", "/sessions")).status === 200); },
    /** Signs a member in on both servers. Returns their way to call either. */
    member: async () => {
      db.run("insert into kv values('portal:role:ann', 'user')");
      for (const path of [join(data, "portal.db"), join(top, "blood-portal.db")]) {
        const d = new Database(path), id = new Uint8Array([9, 9, 9]); d.run("pragma busy_timeout=10000"); d.run("insert into members(profile, name, role, status) values('ann', 'Ann', 'user', 'active')");
        d.run("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, 'ann')", [id]);
        d.run("insert into logins values(?, ?, 1, ?)", [new Bun.CryptoHasher("sha256").update("login-ann").digest("hex"), id, Date.now() / 1000 + 99_999]); d.close();
      }
      return (side: Side, path: string, body?: Record<string, unknown>) => api(side, path, body, "portal=login-ann");
    },
    /** Waits for the chat to look finished, then a little longer, so a late extra turn or row shows too. */
    settled: async (id: string, done: (rows: string[]) => boolean) => { await until(() => claims() === 0 && done(rows(id))); await Bun.sleep(500); return rows(id); },
    /** A chat the TypeScript started, with its first turn over. */
    chat: async () => { speed.ms = 50; const { v } = await api("TypeScript", "/sessions", { text: "seed" }); await until(() => claims() === 0 && rows(v.session).length === 2); await Bun.sleep(200); speed.ms = 900; turns.length = 0; return v.session as string; },
    overlap: () => { const t = turns.toSorted((x, y) => x.from - y.from); return t.some((x, i) => i > 0 && x.from < t[i - 1]!.to); },
    stop: async (what: string) => {
      check(`${what}: the database is sound`, (db.query("pragma quick_check").get() as any).quick_check === "ok"); db.close();
      await end([processes.Blood, processes.TypeScript, portal]); await model.stop(true);
    },
    logs: () => ["portal", "gateway", "blood"].map(n => `-- ${n}\n${readFileSync(join(top, `${n}.log`), "utf8").slice(-1200)}`).join("\n"),
  };
  if (!up) { await end([processes.Blood, processes.TypeScript, portal]); throw new Error(`the servers didn't start\n${pairOf.logs()}`); }
  return pairOf;
}
type Pair = Awaited<ReturnType<typeof pair>>;

/** Another program can take a port between the check and the start. Only that is tried again. */
const started = async (options: Parameters<typeof pair>[0], tries = 3): Promise<Pair> => {
  try { return await pair(options); } catch (e) { if (tries > 1 && /port \d+ in use|is taken|EADDRINUSE|AddrInUse/i.test(String(e))) return started(options, tries - 1); throw e; }
};

const messages = async (p: Pair) => {
  for (const first of SIDES) {
    const second = other(first);
    for (const gap of [0, 50, 300]) {
      const id = await p.chat(), one = p.say(first, id, "one"); await Bun.sleep(gap); const sent = await Promise.all([one, p.say(second, id, "two")]);
      const got = (await p.settled(id, r => r.length === 6)).slice(2), by = p.turns[0]?.by as Side, order = got[0] === "user:one" ? ["one", "two"] : ["two", "one"];
      check(`${first}, then ${second} ${gap} ms later: one turn after the other, on one server`, same(sent.map(r => r.v.status).sort(), ["queued", "started"]) && same(got, [`user:${order[0]}`, reply(by), `user:${order[1]}`, reply(by)]) && p.turns.length === 2 && !p.overlap() && (gap < 300 || by === first), [sent, got, p.turns]);
    }
    {
      const id = await p.chat(); p.speed.ms = 4000; await p.say(first, id, "long"); await until(() => p.turns.length); const r = await p.api(second, `/sessions/${id}/stop`, {}), began = Date.now();
      await until(() => p.claims() === 0, 3000); const took = Date.now() - began; await Bun.sleep(4000);
      check(`${second} stops a ${first} turn`, r.status === 200 && took < 2500 && same(p.rows(id).slice(2), ["user:long"]), [r, took, p.rows(id)]);
    }
    {
      const id = await p.chat(); await p.say(first, id, "/handoff"); await until(() => p.turns.length); const r = await p.say(second, id, "during"), got = await p.settled(id, r => r.at(-1) === reply(first) && r.includes("user:during"));
      check(`a message through ${second} during a ${first} handoff lands in the new thread`, r.v.status === "queued" && got.length === 3 && got[0]!.startsWith("user:[Handed off") && same(got.slice(1), ["user:during", reply(first)]) && !p.overlap(), [r, got, p.turns]);
    }
  }
};

const broadcasts = async (p: Pair) => {
  for (const via of SIDES) {
    const [ts, blood, idle, from] = [await p.chat(), await p.chat(), await p.chat(), await p.chat()], ids = [ts, blood, idle], group = (await p.api(via, "/groups", { name: `made up ${via}` })).v.id;
    for (const id of ids) await p.api(via, `/sessions/${id}/group`, { group });
    p.speed.ms = 2500; await p.say("TypeScript", ts, "busy"); await p.say("Blood", blood, "busy"); await until(() => p.turns.length === 2);
    const r = await p.api(via, `/groups/${group}/broadcast`, { text: "news", sessions: ids, from }); p.speed.ms = 300;
    const got: string[][] = []; for (const [id, n] of [[ts, 6], [blood, 6], [idle, 4]] as const) got.push((await p.settled(id, r => r.length === n)).slice(2).map(r => r.replace(/^user:\[From another thread.*/, "news")));
    check(`a broadcast through ${via} reaches busy and idle chats once each`, r.status === 200 && r.v.sent.length === 3 && !r.v.failed.length && same(got, [["user:busy", reply("TypeScript"), "news", reply("TypeScript")], ["user:busy", reply("Blood"), "news", reply("Blood")], ["news", reply(via)]]), [r, got]);
  }
};

const edits = async (p: Pair) => {
  for (const first of SIDES) {
    const second = other(first);
    {
      const id = await p.chat(); for (let i = 0; i < 8; i++) p.db.run("insert into messages(session_id, role, content, timestamp) values(?, ?, ?, ?)", [id, i % 2 ? "assistant" : "user", `${i} ${"made up words ".repeat(8000)}`, Date.now() / 1000]);
      await p.say(first, id, "one"); await until(() => p.turns.length); const r = await p.say(second, id, "two"), got = await p.settled(id, r => same(r.slice(-2), ["user:two", reply(first)]));
      const summaries = got.filter(r => r.startsWith("system:[Compacted")).length;
      check(`a message through ${second} waits while ${first} compacts`, r.v.status === "queued" && summaries === 1 && p.turns.length === 3 && p.turns.every(t => t.by === first) && !p.overlap() && same(got.slice(-3), [reply(first), "user:two", reply(first)]), [r, summaries, got.slice(-5), p.turns]);
    }
    {
      const id = await p.chat(); p.speed.ms = 4000; await p.say(first, id, "long"); await until(() => p.turns.length); const r = await p.api(second, `/sessions/${id}/delete`, {}); await Bun.sleep(4500);
      const left = (p.db.query("select (select count(*) from messages where session_id=?1) + (select count(*) from sessions where id=?1) n").get(id) as { n: number }).n;
      check(`${second} deletes a chat ${first} is working in, and nothing comes back`, r.status === 200 && left === 0 && p.claims() === 0, [r, left, p.claims()]);
    }
  }
  const lost: string[] = [], refused: unknown[] = [];
  for (let i = 0; i < 25; i++) {
    const r = await Promise.all(SIDES.map(side => p.api(side, "/mcp/servers", { name: `${side}${i}`, command: "/bin/true", args: [] }))); refused.push(...r.filter(x => x.status !== 200));
    const saved = JSON.parse((p.db.query("select value from kv where key='config:default'").get() as { value: string }).value).mcp_servers ?? {}; lost.push(...SIDES.map(side => `${side}${i}`).filter(name => !saved[name]));
  }
  check("25 pairs of settings edits made at the same moment are all kept", !lost.length && !refused.length, [lost, refused]);
};

const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };

const mcp = async (p: Pair) => {
  const script = join(p.top, "mcp.py"), log = join(p.top, "mcp.log"); writeFileSync(script, MCP); writeFileSync(log, "");
  const add = (side: Side, name: string) => p.api(side, "/mcp/servers", { name, command: "/usr/bin/python3", args: ["-I", script, log, name] });
  /** Every start of a server so far, and which of them still run. */
  const runs = (name: string) => readFileSync(log, "utf8").split("\n").map(l => l.split(" ")).filter(l => l[0] === name).map(l => ({ pid: l[1]!, by: SIDES.find(s => p.processes[s].pid === Number(l[2])) ?? l[2] }));
  const starts = (name: string) => SIDES.map(side => runs(name).filter(r => r.by === side).length), running = (name: string) => runs(name).filter(r => alive(r.pid)).map(r => r.by).sort();
  const shown = async (side: Side, name: string) => ((await p.api(side, "/mcp")).v.servers as { name: string; status: string }[]).find(s => s.name === name)?.status ?? "none";
  /** What both show for a server once they agree on `status`, and again after a few more looks. */
  const both = async (name: string, status: string) => { const now = async () => Promise.all(SIDES.map(side => shown(side, name))); await until(async () => (await now()).every(s => s === status), 8000); await Bun.sleep(3000); return [await now(), starts(name), running(name)]; };
  const all = (status: string, count: number, up: boolean) => [[status, status], [count, count], up ? ["Blood", "TypeScript"] : []];
  await add("TypeScript", "slow"); await both("slow", "connected");
  for (const first of SIDES) {
    const second = other(first), name = `by-${first}`;
    for (const [what, act, want] of [
      ["added", () => add(first, name), all("connected", 1, true)],
      ["switched off", () => p.api(first, `/mcp/servers/${name}/enabled`, { enabled: false }), all("disabled", 1, false)],
      ["switched on", () => p.api(first, `/mcp/servers/${name}/enabled`, { enabled: true }), all("connected", 2, true)],
      ["removed", () => p.api(first, `/mcp/servers/${name}/remove`, {}), all("none", 2, false)],
    ] as const) {
      const r = await act(), got = await both(name, want[0]![0] as string);
      check(`an MCP server ${what} through ${first} is ${what} on both, started once each`, r.status === 200 && same(got, want), [r, got]);
    }
    const id = await p.chat(); p.speed.ms = 50; await p.say(second, id, "USE THE TOOL"); await until(() => p.turns.length); await Bun.sleep(500);
    const made = await Promise.all(SIDES.map(side => add(side, `during-${first}-${side}`))), got = (await p.settled(id, r => r.at(-1)!.startsWith("assistant:") && r.at(-1) !== "assistant:")).at(-1);
    const seen = await Promise.all(SIDES.map(side => shown(side, `during-${first}-${other(side)}`)));
    check(`a tool call on ${second} outlives edits to other MCP servers through either`, made.every(r => r.status === 200) && got === `${reply(second)} after the tool` && same(seen, ["connected", "connected"]) && same(starts("slow"), [1, 1]), [made, got, seen, starts("slow")]);
  }
};

const keys = async (p: Pair) => {
  const connected = async (side: Side) => ((await p.api(side, "/providers")).v as { slug: string; connected: boolean }[]).find(r => r.slug === "openrouter")?.connected;
  const agree = async (want: boolean) => { const now = () => Promise.all(SIDES.map(connected)); await until(async () => (await now()).every(c => c === want), 4000); return now(); };
  check("no key is saved to begin with", same(await agree(false), [false, false]));
  for (const first of SIDES) {
    const saved = await p.api(first, "/providers/openrouter/key", { value: "made-up-key" }), on = await agree(true), removed = await p.api(first, "/providers/openrouter/remove", {}), off = await agree(false);
    check(`a provider key saved and removed through ${first} reaches both`, saved.status === 200 && removed.status === 200 && same([on, off], [[true, true], [false, false]]), [saved, on, removed, off]);
  }
};

const agy = async (p: Pair) => {
  for (const first of SIDES) {
    const second = other(first);
    {
      const id = (await p.api(first, "/sessions", { text: "SLOW" })).v.session; await until(() => p.claims() === 1); await Bun.sleep(1500); const queued = await p.say(second, id, "extra"), { id: message, timestamp } = queued.v;
      const now = () => p.api(second, `/sessions/${id}/send-now`, { id: message, timestamp }), r = await now(), again = await now(), got = await p.settled(id, r => r.length === 3);
      check(`send-now through ${second} joins a ${first} turn, once`, queued.v.status === "queued" && r.status === 200 && again.status === 409 && same(got, ["user:SLOW", "user:extra", "assistant:Working. steered. done"]), [queued, r, again, got]);
    }
    for (const via of SIDES) {
      const id = (await p.api(first, "/sessions", { text: "ASK" })).v.session, asked = await p.shown(via, id);
      const answer = (choice: string) => p.api(via, `/requests/${asked?.id}`, { result: { choice } }), r = await answer("once"), again = await answer("deny"), got = await p.settled(id, r => r.length === 2);
      check(`an approval in a ${first} turn is answered through ${via}, once`, r.status === 200 && again.status === 400 && same(got, ["user:ASK", "assistant:Working. o-allow_once"]), [asked, r, again, got]);
    }
  }
};

/** What someone sees who has the chat open in one server's Portal once its approval is gone. */
const closed = (p: Pair, side: Side, id: string, ms: number) => until(async () => { const { v } = await p.api(side, `/sessions/${id}`); return !v.requests.length && v.status !== "needs you" && v.status !== "working"; }, ms);

const approvals = async (p: Pair) => {
  const ann = await p.member();
  for (const first of SIDES) {
    const second = other(first), ask = async () => (await p.api(first, "/sessions", { text: "ASK" })).v.session as string;
    {
      const id = await ask(), here = await p.shown(first, id), there = await p.shown(second, id), status = (await p.api(second, `/sessions/${id}`)).v.status;
      check(`${second} shows an approval from a ${first} turn as ${first} does`, same([here?.id, here?.method, here?.params], [there?.id, there?.method, there?.params]) && !!there && status === "needs you", [here, there, status]);
      for (const side of SIDES) {
        const seen = await ann(side, `/sessions/${id}`), tried = await ann(side, `/requests/${here?.id}`, { result: { choice: "once" } });
        check(`a member on ${side} can't see or answer the owner's approval from a ${first} turn`, seen.status === 404 && tried.status === 403 && !!(await p.shown(first, id)), [seen, tried]);
      }
      const answers = await Promise.all(SIDES.map(side => p.api(side, `/requests/${here?.id}`, { result: { choice: side === first ? "once" : "deny" } }))), won = answers.findIndex(a => a.status === 200);
      const got = await p.settled(id, r => r.length === 2), gone = await Promise.all(SIDES.map(side => closed(p, side, id, 5000)));
      check(`a ${first} approval answered on both at once takes one answer and closes on both`, same(answers.map(a => a.status).sort(), [200, 400]) && same(got, ["user:ASK", `assistant:Working. o-${SIDES[won] === first ? "allow_once" : "reject_once"}`]) && gone.every(Boolean), [answers, got, gone]);
    }
    {
      const id = await ask(), here = await p.shown(first, id); await p.shown(second, id); const r = await p.api(second, `/requests/${here?.id}`, { result: { choice: "once" } }); await p.settled(id, r => r.length === 2);
      const gone = await Promise.all(SIDES.map(side => closed(p, side, id, 5000)));
      check(`a ${first} approval answered through ${second} closes on both`, r.status === 200 && gone.every(Boolean), [r, gone]);
    }
    {
      const id = await ask(); await p.shown(second, id); await p.api(first, `/sessions/${id}/stop`, {});
      check(`an open ${first} approval closes on ${second} when its turn is stopped`, !!(await closed(p, second, id, 5000)), (await p.api(second, `/sessions/${id}`)).v);
    }
  }
  const id = (await p.api("Blood", "/sessions", { text: "ASK" })).v.session, before = await p.shown("TypeScript", id); await p.restartPortal(); const after = await p.shown("TypeScript", id);
  const r = await p.api("TypeScript", `/requests/${after?.id}`, { result: { choice: "once" } }), got = await p.settled(id, r => r.length === 2);
  check("a restarted TypeScript Portal shows Blood's approval again, and can answer it", !!before && before.id === after?.id && r.status === 200 && got[1] === "assistant:Working. o-allow_once", [before, after, r, got]);
};

/** Both servers write the same vault, so either can take the value for the other's turn. */
const typed = async (p: Pair) => {
  const vault = new SecretsVault(p.home); p.speed.ms = 50;
  for (const first of SIDES) for (const via of SIDES) {
    const id = (await p.api(first, "/sessions", { text: "NEED A KEY" })).v.session, asked = await p.shown(via, id), value = `made_up_${first}_${via}`;
    const r = await p.api(via, `/requests/${asked?.id}`, { result: { value } }), got = await p.settled(id, r => r.at(-1)!.includes("already_stored")), about = vault.about("SHARED_KEY");
    const gone = await Promise.all(SIDES.map(side => closed(p, side, id, 5000)));
    check(`a secret a ${first} turn waits for is typed through ${via} and saved once`, asked?.method === "secret" && same([asked.params.name, asked.params.note], ["SHARED_KEY", first]) && r.status === 200 && vault.get("SHARED_KEY") === value && same([about?.note, about?.origin], [first, "you"]) && got.length >= 2 && !JSON.stringify(p.db.query("select content from messages where session_id=?").all(id)).includes(value) && gone.every(Boolean), [asked, r, about, got, gone]);
  }
  vault.close();
};

const approvalLost = (first: Side, how: "SIGKILL" | "SIGSTOP") => async (p: Pair) => {
  const second = other(first), id = (await p.api(first, "/sessions", { text: "ASK" })).v.session, asked = await p.shown(second, id); p.processes[first].kill(how);
  if (how === "SIGKILL") { check(`${first} killed with an approval open: it closes on ${second}`, !!asked && !!(await closed(p, second, id, 5000)), [asked, (await p.api(second, `/sessions/${id}`)).v]); return; }
  await Bun.sleep(6000); const kept = (await p.api(second, `/sessions/${id}`)).v.requests, gone = await closed(p, second, id, 20_000); p.processes[first].kill("SIGCONT");
  check(`${first} frozen with an approval open: ${second} keeps showing it, until the claim runs out`, !!asked && kept.length === 1 && !!gone, [asked, kept, gone]);
};

/** A pretend third server that lists an approval and never replies to an answer. It is slow to list, so looks that overlap would show. */
const unclear = async (p: Pair) => {
  const id = await p.chat(), looks = new Map<string, { now: number; most: number; all: number }>(), answers: string[] = []; let open = true;
  const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req) {
    const { method, args } = await req.json() as { method: string; args: unknown[] }, by = req.headers.get("user-agent") ?? "none";
    if (method === "answer") { answers.push(String(args[0])); await Bun.sleep(30_000); return Response.json(true); }
    if (method !== "asks") return Response.json(null);
    const seen = looks.get(by) ?? { now: 0, most: 0, all: 0 }; looks.set(by, seen); seen.now++; seen.all++; seen.most = Math.max(seen.most, seen.now); await Bun.sleep(1500); seen.now--;
    return Response.json(open ? SIDES.map(side => ({ session: id, id: `for-${side}`, method: "approval", params: { choices: ["once", "deny"] } })) : []);
  } });
  writeFileSync(join(p.home, "servers/pretend.json"), JSON.stringify({ server: "pretend", pid: process.pid, port: fake.port, token: "peer", claims: 1 }), { mode: 0o600 });
  const chat = (p.db.query("select chat_id from sessions where id=?").get(id) as { chat_id: string }).chat_id, claim = `turn-claim:${JSON.stringify(["default", "portal", chat])}`;
  p.db.run("insert into kv values(?, ?)", [claim, JSON.stringify({ server: "pretend", token: "t", expires: Date.now() + 120_000 })]);
  const ids = async (side: Side) => ((await p.api(side, `/sessions/${id}`)).v.requests as { id: string }[]).map(r => r.id);
  for (const side of SIDES) await until(async () => (await ids(side)).length === 2);
  const said = await Promise.all(SIDES.map(side => p.api(side, `/requests/for-${side}`, { result: { choice: "once" } }))); await Bun.sleep(4000);
  for (const [i, side] of SIDES.entries()) {
    const tries = answers.filter(a => a === `for-${side}`).length, left = await ids(side);
    check(`${side} says an answer that got no reply is unconfirmed, sends it once and keeps showing the approval`, said[i]!.status >= 400 && JSON.stringify(said[i]!.v).includes("didn't confirm") && tries === 1 && left.includes(`for-${side}`), [said[i], tries, left]);
  }
  open = false; for (const side of SIDES) check(`${side} drops it once that server's list does`, !!(await until(async () => !(await ids(side)).length, 8000)), await ids(side));
  check("each server has one look at a time", looks.size === 2 && [...looks.values()].every(l => l.most === 1 && l.all > 3), [...looks]);
  p.db.run("delete from kv where key=?", [claim]); await fake.stop(true);
};

/** Members only get answers from the TypeScript so far, on the owner's shared model. */
const members = async (p: Pair) => {
  const ann = await p.member(), made = await ann("TypeScript", "/sessions", { text: "hello" }), id = made.v.session, got = await p.settled(id, r => r.length === 2);
  check("a member's turn runs on the TypeScript beside Blood", made.status === 200 && same(got, ["user:hello", reply("TypeScript")]), [made, got]);
  const seen = await ann("Blood", `/sessions/${id}`); check("the member can read that chat on Blood", seen.status === 200 && seen.v.messages.length === 2, seen);
  p.speed.ms = 4000; p.turns.length = 0; await ann("TypeScript", `/sessions/${id}/messages`, { text: "long" }); await until(() => p.turns.length); const r = await ann("Blood", `/sessions/${id}/stop`, {}), ended = await until(() => p.claims() === 0, 2500); await Bun.sleep(4000);
  check("the member stops it from Blood", r.status === 200 && !!ended && same(p.rows(id).slice(2), ["user:long"]), [r, ended, p.rows(id)]);
};

/** A member's login stays while a program on either server uses it. */
const memberLogins = async (p: Pair) => {
  const ann = await p.member(), own = join(p.home, "member-providers", new Bun.CryptoHasher("sha256").update("ann").digest("hex"), "initial");
  const add = (provider: string, id: string) => {
    const folder = provider === "antigravity" ? join(own, provider) : join(own, "claude-logins", id); mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (provider === "antigravity") writeFileSync(join(folder, "account"), "ann@example.test");
    else { writeFileSync(join(folder, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "made-up", expiresAt: Date.now() + 9e6 } })); writeFileSync(join(folder, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: `${id}@example.test` } })); }
    for (const mark of ["asked", "answered"]) rmSync(`${folder}.${mark}`, { force: true }); return folder;
  };
  for (const user of SIDES) for (const [provider, name] of [["claude-subscription", "Claude"], ["antigravity", "Antigravity"]] as const) {
    const id = provider === "antigravity" ? provider : `one-${user}`, folder = add(provider, id), remove = () => ann(other(user), `/providers/${provider}/accounts/${id}/remove`, {});
    const page = ann(user, `/usage?provider=${provider}`), asked = await until(() => existsSync(`${folder}.asked`), 8000), early = await remove(), kept = existsSync(folder) && !existsSync(`${folder}.answered`);
    check(`${user} uses a member's ${name} login: ${other(user)} refuses to remove it`, !!asked && early.status === 400 && JSON.stringify(early.v).includes(`${name} is using this login`) && kept, [asked, early, kept]);
    const read = await page, late = await until(async () => (await remove()).status === 200, 5000);
    check(`and removes it once the program has ended`, read.status === 200 && existsSync(`${folder}.answered`) && !!late && !existsSync(folder), [read, late, existsSync(folder)]);
  }
  const folder = add("claude-subscription", "crash"); void ann("Blood", "/usage?provider=claude-subscription").catch(() => {}); const asked = await until(() => existsSync(`${folder}.asked`), 8000);
  p.processes.Blood.kill("SIGKILL"); await p.processes.Blood.exited; const r = await ann("TypeScript", "/providers/claude-subscription/accounts/crash/remove", {});
  check("Blood killed while using a member's login: the TypeScript can remove it", !!asked && r.status === 200 && !existsSync(folder), [asked, r]);
};

const frozen = async (p: Pair) => {
  for (const first of SIDES) {
    const second = other(first), id = await p.chat(); p.speed.ms = 3000; await p.say(first, id, "one"); await until(() => p.turns.length); p.processes[first].kill("SIGSTOP"); await Bun.sleep(21_500); p.speed.ms = 900;
    const r = await p.say(second, id, "two"); await Bun.sleep(300); p.processes[first].kill("SIGCONT"); const got = (await p.settled(id, r => r.at(-1) === reply(second))).slice(2);
    check(`${first} frozen past its claim: ${second} takes the chat, and the late reply isn't saved`, r.v.status === "started" && same(got, ["user:one", "user:two", reply(second)]), [r, got]);
    await p.say(first, id, "three"); const after = (await p.settled(id, r => r.length === 7)).slice(-2); check(`${first} works in the chat again afterwards`, same(after, ["user:three", reply(first)]), after);
  }
};

const killed = (first: Side) => async (p: Pair) => {
  const second = other(first), id = await p.chat(); p.speed.ms = 3000; await p.say(first, id, "one"); await until(() => p.turns.length); p.processes[first].kill("SIGKILL"); await p.processes[first].exited; p.speed.ms = 900;
  const r = await p.say(second, id, "two"), got = (await p.settled(id, r => r.at(-1) === reply(second))).slice(2);
  check(`${first} killed mid-turn: ${second} takes the chat over`, r.v.status === "started" && same(got, ["user:one", "user:two", reply(second)]), [r, got]);
};

const off = async (p: Pair) => {
  const id = await p.chat(), refused = await p.say("Blood", id, "one"); await Bun.sleep(1500);
  check("TypeScript setting off: Blood refuses to start a turn, and says how to fix it", refused.status === 400 && String(refused.v.error ?? refused.v.message ?? refused.v).includes("NAKO_SHARED_HOME=1") && !p.turns.length && p.rows(id).length === 2, [refused, p.rows(id)]);
  const r = await p.say("TypeScript", id, "two"), got = (await p.settled(id, r => r.length === 4)).slice(2); check("TypeScript setting off: the TypeScript answers as before", r.v.status === "started" && same(got, ["user:two", reply("TypeScript")]), [r, got]);
};

// Each part has its own home. They run at the same time because some of them wait out a 20 s claim.
await Promise.all(([
  ["messages", messages, {}], ["broadcasts", broadcasts, {}], ["edits", edits, { handoff: false }], ["mcp", mcp, { mcp: true }], ["keys", keys, {}], ["agy", agy, { agy: true }], ["frozen", frozen, {}],
  ["approvals", approvals, { agy: true }], ["typed secrets", typed, {}], ["members", members, {}], ["member logins", memberLogins, { usage: true }], ["unclear", unclear, {}],
  ...SIDES.flatMap(side => (["SIGKILL", "SIGSTOP"] as const).map(how => [`approval, ${side} ${how}`, approvalLost(side, how), { agy: true }] as const)),
  ["TypeScript killed", killed("TypeScript"), {}], ["Blood killed", killed("Blood"), {}], ["off", off, { shared: false }],
] as const).map(async ([name, run, options]) => {
  let p: Pair | undefined; const before = bad;
  try { p = await started(options); await run(p); } catch (e) { check(`${name}: it ran to the end`, false, String((e as Error).stack)); }
  if (p) { await p.stop(name); if (bad > before) console.log(`-- logs while ${name} ran\n${p.logs()}`); }
}));
await end(spawned.filter(p => p.exitCode === null && p.signalCode === null));
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
