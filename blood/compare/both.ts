/**
 * Runs the TypeScript modules and a built Blood server on one made-up home and database, against fakes on this machine. Without NAKO_BLOOD_BACKGROUND,
 * Blood must leave everything that happens once per home to the TypeScript. With it, a Blood server on its own must do that work.
 *
 * Run from blood/: bun compare/both.ts <server binary> <TypeScript checkout>
 * The checkout needs `bun install` in its agent/ and portal/server/. Every person, token and message is made up, and no network is reachable.
 */
import "./offline.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discordFault, slackFault } from "./strict.ts";

if (process.argv.length < 4) { console.log("bun compare/both.ts <server binary> <TypeScript checkout>"); process.exit(2); }
const from = (path: string) => import(join(resolve(process.argv[3]!), path));
const { openDatabase } = await from("agent/src/db/database.ts"), { McpTokenStore, refreshIfNeeded } = await from("agent/src/mcp/oauth.ts"), { lockSupervisor } = await from("portal/server/gateway/control.ts");
const { portalScope } = await from("portal/server/gateway/delegation/slack-profiles.ts"), { createDiscord } = await from("portal/server/gateway/modules/discord/index.ts"), { createSlack } = await from("portal/server/gateway/modules/slack/index.ts");
const { ModuleHost } = await from("portal/server/gateway/modules/host.ts"), { NakoRuntime } = await from("portal/server/gateway/runtime.ts"), { turnPolicy } = await from("portal/server/gateway/policy.ts"), { ConfigStore } = await from("agent/src/db/config.ts");

const home = join(mkdtempSync(join(tmpdir(), "nako-both-")), "home"); mkdirSync(join(home, "mcp-tokens"), { recursive: true });
const OWNER = "123456789012345678", posts: string[] = [], renewals: string[] = [], outputs: string[] = [], socks: Record<string, any[]> = { slack: [], discord: [] };
let bad = 0, valid = "good", writes = 0, refused = 0, onRefuse: (() => Promise<unknown>) | undefined;
const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1500)); };
const until = async (what: string, f: () => any, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await f()) return true; check(`waited for ${what}`, false); return false; };
let next = "refresh-0";
const rejected: unknown[] = []; let holding = 0;
const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req, server) {
  const url = new URL(req.url), path = url.pathname;
  if (req.headers.get("upgrade") === "websocket") return server.upgrade(req, { data: { name: path.includes("slack") ? "slack" : "discord" } }) ? undefined : new Response(null, { status: 400 });
  const raw = await req.text(); let body: any = {}; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
  const by = (req.headers.get("user-agent") ?? "").startsWith("Bun") ? "ts" : "blood";
  if (path === "/token") {
    renewals.push(by); const again = body.refresh_token !== next; if (again) return Response.json({ error: "invalid_grant" }, { status: 400 });
    next = `refresh-${renewals.length}`; valid = `access-${renewals.length}`; return Response.json({ access_token: valid, refresh_token: next, token_type: "Bearer", expires_in: 3600 });
  }
  if (path === "/mcp") {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (req.headers.get("authorization") !== `Bearer ${valid}`) { refused++; const act = onRefuse; onRefuse = undefined; await act?.(); return new Response("no", { status: 401 }); }
    if (body.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }
      : body.method === "tools/list" ? { tools: [{ name: "ping", description: "Pings", inputSchema: { type: "object", properties: {} } }] } : { content: [{ type: "text", text: "pong" }] } });
  }
  if (path.startsWith("/discord/")) {
    const turnDown = (status: number) => { rejected.push([by, req.method, path, status, raw]); return Response.json({ message: "Invalid" }, { status }); };
    if (path === "/discord/channels/101" && req.method === "GET") return Response.json({ id: "101", type: 1, recipients: [{ id: "202", username: "sky" }] });
    if (path === "/discord/channels/101/typing") return new Response(null, { status: 204 });
    if (path !== "/discord/channels/101/messages" || req.method !== "POST") return turnDown(404);
    if (discordFault(req.headers.get("content-type") ?? "", body)) return turnDown(400);
    posts.push(`${by} discord ${body.content}`); return Response.json({ id: String(9000 + posts.length), channel_id: "101" });
  }
  if (path.startsWith("/slack/")) {
    const user = body.user ?? body.users ?? "UMATE", method = path.slice(7), fault = slackFault(method, (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded"), body);
    if (fault) { rejected.push([by, method, fault, raw]); return Response.json({ ok: false, error: fault }); }
    if (method === "chat.postMessage") posts.push(`${by} slack ${body.text}`);
    return Response.json({ ok: true, ...({
      "auth.test": { team_id: "TEAM", user_id: "UBOT", bot_id: "BSELF" }, "apps.connections.open": { url: `ws://127.0.0.1:${fake.port}/slack-socket` },
      "users.info": { user: { id: user, name: "x", real_name: "Mira Lee", team_id: "TEAM", is_bot: false, deleted: false, is_restricted: false, is_ultra_restricted: false } },
      "conversations.info": { channel: { id: body.channel, is_member: true, is_shared: false, is_ext_shared: false, is_im: false, is_mpim: false, is_private: true, is_channel: true } },
      "conversations.members": { members: ["UOWNER", "UMATE"] }, "conversations.open": { channel: { id: "D7" } }, "conversations.history": { messages: [] }, "conversations.replies": { messages: [] }, "chat.postMessage": { ts: `900.${posts.length}` },
    } as any)[method] });
  }
  const ev = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  // The model: it calls the tool a message names, hands requests back, or just answers. Only replies for members come without tools.
  const items: any[] = body.input ?? [], at = items.findLastIndex(m => m.role === "user"), done = items.slice(at + 1).filter(m => m.type === "function_call_output"), tools = (body.tools ?? []).map((t: any) => t.name);
  if (!tools.length) writes++; for (const m of done) outputs.push(typeof m.output === "string" ? m.output : JSON.stringify(m.output));
  const words = JSON.stringify(items[at] ?? ""), named = /CALL (\S+) (\{.*?\}) END/.exec(words.replaceAll("\\", ""));
  if (words.includes("HOLD") && (!named || done.length)) { holding++; await new Promise(() => {}); }
  const call = done.length ? undefined : tools.includes("return_result") ? ["return_result", { message: "print approved" }] : tools.includes("send_to_requester") ? ["send_to_requester", { message: "Come by at noon." }]
    : named ? ["tool_call", { calls: [{ name: named[1], arguments: JSON.parse(named[2]!) }] }] : undefined;
  const item = call && { type: "function_call", id: "f", call_id: "c", name: call[0], arguments: JSON.stringify(call[1]) }, usage = { input_tokens: 1, output_tokens: 1 };
  return new Response((item ? ev("response.output_item.added", { output_index: 0, item: { ...item, arguments: "" } }) + ev("response.function_call_arguments.delta", { output_index: 0, delta: item.arguments }) + ev("response.output_item.done", { output_index: 0, item })
    : ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: "answer from Blood" })) + ev("response.completed", { response: { status: "completed", output: [], usage } }), { headers: { "content-type": "text/event-stream" } });
}, websocket: {
  open(ws: any) { socks[ws.data.name]!.push(ws); ws.send(JSON.stringify(ws.data.name === "slack" ? { type: "hello" } : { op: 10, d: { heartbeat_interval: 41250 } })); },
  message(ws: any, m) { const v = JSON.parse(String(m)); if (v.op === 2) { ws.data.ready = true; ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "S", resume_gateway_url: `ws://127.0.0.1:${fake.port}/discord-socket`, user: { id: "900" } } })); } if (v.op === 1) ws.send('{"op":11}'); },
  close(ws: any) { socks[ws.data.name] = socks[ws.data.name]!.filter(s => s !== ws); },
} });
const base = `http://127.0.0.1:${fake.port}`;
writeFileSync(join(home, ".env"), "OPENAI_API_KEY=fake\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n");
const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(join(home, "nako.db")) }), { store } = runtime, db = store.db;
const config = { model: { provider: "openai", default: "m" }, slack: { coworker_access: true, team_preset: "tp", default_profile: { team: "TEAM", permissions: "read" } },
  modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } }, discord: { enabled: true, settings: { my_account: OWNER } } },
  mcp_servers: { made_up: { url: `${base}/mcp`, auth: "oauth", enabled: true } } };
for (const [k, v] of Object.entries({ "config:default": config, "portal:model_presets": [{ id: "tp", name: "Team", pick: { provider: "openai", model: "m", effort: "low" } }],
  "access:default:slack-users": ["UOWNER", "UMATE"], "access:default:slack-admins": ["UOWNER"], "access:default:discord-users": ["202"], "access:default:discord-owners": [OWNER] })) await store.setKv(k, JSON.stringify(v));
// The model is a stand-in, but every turn gets the TypeScript's real policy first.
const picked: any[] = [], policies = new Map<any, any>();
runtime.facade = { runTurn: async (request: any) => (picked.push(request), policies.set(request, await turnPolicy(runtime, request, await new ConfigStore(store).get(), modules).catch((e: Error) => ({ refused: e.message }))), { text: "answer from TypeScript", outcome: "success" }), restrictedReply: async () => "Your poster is ready." } as any;
const modules = new ModuleHost({ runtime, modules: [createSlack({ apiUrl: `${base}/slack` }), createDiscord({ apiUrl: `${base}/discord`, gatewayUrl: `ws://127.0.0.1:${fake.port}/discord-socket` })], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
let blood: ReturnType<typeof spawn> | undefined;
let port = 0;
const start = async (more: object = {}) => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() }), p = probe.port; port = p!; await probe.stop(true); const log = openSync(join(home, "../log"), "a");
  blood = spawn(process.argv[2]!, [], { cwd: home, stdio: ["ignore", log, log], env: { PATH: "/usr/bin:/bin", HOME: join(home, ".."), NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(home, "nako.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: base, ...more } });
  await until("Blood", () => fetch(`http://127.0.0.1:${port}/api/me`, { headers: { authorization: "Bearer made-up" } }).then(() => true, () => false));
};
const stop = () => new Promise<void>(done => { blood!.once("exit", () => done()); blood!.kill("SIGTERM"); });
const api = async (path: string, data?: any) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/${path}`, { method: data === undefined ? "GET" : "POST", headers: { authorization: "Bearer made-up", ...(data instanceof FormData ? {} : { "content-type": "application/json" }) }, body: data === undefined ? undefined : data instanceof FormData ? data : JSON.stringify(data) });
  return { status: r.status, ...(await r.json().catch(() => ({})) as any) };
};
const form = (text: string) => { const f = new FormData(); f.set("text", text); return f; };
/** Has Blood's model call one tool, and answers what the tool said. */
const tool = async (name: string, args: object) => {
  outputs.length = 0; const { session } = await api("sessions", form(`CALL ${name} ${JSON.stringify(args)} END`));
  await until("the turn to end", async () => outputs.length > 0 && !(await api(`sessions/${session}`)).running); return outputs.join(" ");
};
const file = join(home, "mcp-tokens/made_up.json"), saved = () => JSON.parse(readFileSync(file, "utf8"));
const token = (access: string, refresh: string, left: number) => writeFileSync(file, JSON.stringify({ access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, expires_at: Date.now() / 1000 + left }));
const renew = () => refreshIfNeeded(new McpTokenStore(join(home, "mcp-tokens"), "made_up"));
const mcp = async () => (await api("mcp")).servers?.[0] ?? {};
const settings = { NAKO_DRAIN_TIMEOUT_S: "0", NAKO_BLOOD_CRON: "1", NAKO_BLOOD_SLACK_API: `${base}/slack`, NAKO_BLOOD_DISCORD_API: `${base}/discord`, NAKO_BLOOD_DISCORD_GATEWAY: `ws://127.0.0.1:${fake.port}/discord-socket` };
const state = async (id: string) => (await db.selectFrom("owner_requests").selectAll().where("id", "=", id).executeTakeFirstOrThrow());
const log = () => readFileSync(join(home, "../log"), "utf8"), MOVED = "doesn't renew logins";
let unlock: (() => void) | undefined;
try {
  writeFileSync(join(home, "mcp-tokens/made_up.meta.json"), JSON.stringify({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, response_types_supported: ["code"] }));
  writeFileSync(join(home, "mcp-tokens/made_up.client.json"), JSON.stringify({ client_id: "c", redirect_uris: [`${base}/cb`] }));
  await store.setKv("portal:role:ann", "user"); const { scope } = portalScope(config as any, "ann", true, { github: null, google: null, services: {} }) as any;
  const member = await store.createSession({ source: "portal", chatId: "help", userId: "member", accountId: "ann" }); if (scope !== null) await store.setKv(`portal:work-scope:${member.id}`, scope);
  const asked = await store.appendMessage({ sessionId: member.id, role: "user", content: "check the proof", sender: { type: "user", id: "member" } });
  const told = async () => (await db.selectFrom("messages").select("content").where("session_id", "=", member.id).where("role", "=", "assistant").orderBy("id").execute()).map(r => r.content);
  const portal = JSON.stringify({ source: "portal", chat: "help", user: "member", account: "ann", generation: null, message: asked.id, thread: null, external: null });
  const request = (id: string, session: string, origin: string, more: object = {}) => db.insertInto("owner_requests").values({ id, session_id: session, origin, requester: "Ann", place: "Portal", ask: "check the proof", created: 1, ...more } as any).execute();
  const waiting = async () => {
    await request("w1", member.id, portal, { decision: "decline", response: "not now", answered: 2, delivery: "queued" });
    await request("w2", member.id, portal, { decision: "accept", handback: JSON.stringify({ message: "print approved" }), answered: 2, delivery: "compose" });
    const nap = await store.createSession({ source: "portal", chatId: `nap-${Date.now()}`, userId: "owner", title: "Nap" }); await store.setSnoozedUntil(nap.id, Date.now() / 1000 - 5); return nap.id;
  };

  // The TypeScript is running and owns the work. Blood has every setting but the one that matters.
  unlock = lockSupervisor(home); modules.start(); await until("the TypeScript to connect", () => socks.slack!.length === 1 && socks.discord!.some(s => s.data.ready));
  token("good", "refresh-0", 5); await start(settings); await until("Blood's MCP connection", async () => (await mcp()).status === "connected" || (await mcp()).state === "connected"); const nap = await waiting(); writes = 0; await Bun.sleep(5000);
  check("off: it says so at startup", log().includes("background work: off"), log());
  check("off: a login about to end isn't renewed", renewals.length === 0 && saved().refresh_token === "refresh-0", [renewals, saved()]);
  check("off: a snoozed chat isn't woken", (await store.getSession(nap))!.snoozed_until !== null);
  check("off: nothing is delivered or written for members", (await state("w1")).delivery === "queued" && (await state("w2")).delivery === "compose" && writes === 0 && !(await told()).length, [await state("w1"), await state("w2"), writes, await told()]);
  check("off: Slack and Discord stay with the TypeScript", socks.slack!.length === 1 && socks.discord!.length === 1, [socks.slack!.length, socks.discord!.length]);
  const woken = await store.wakeDueSnoozes(Date.now() / 1000); await modules.flushReplies(); const kept = await renew().then(t => t?.refresh_token, String);
  for (const NAKO_BLOOD_CRON of ["", "1"]) {
    const sockets = socks.slack!.length + socks.discord!.length, port = String(20_000 + Math.floor(Math.random() * 20_000));
    const taken = spawn(process.argv[2]!, [], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: join(home, ".."), NAKO_BLOOD_PORT: port, NAKO_BLOOD_DB: join(home, "nako.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: base, ...settings, NAKO_BLOOD_CRON, NAKO_BLOOD_BACKGROUND: "1" } });
    let words = ""; taken.stderr!.on("data", d => { words += d; }); const code = await Promise.race([new Promise(done => taken.once("exit", done)), Bun.sleep(8000).then(() => "still running")]); taken.kill("SIGKILL");
    check(`on, with the TypeScript running and cron ${NAKO_BLOOD_CRON ? "on" : "unset"}: Blood refuses to start and touches nothing`, code === 1 && words.includes("another Nako") && socks.slack!.length + socks.discord!.length === sockets && renewals.join() === "ts", [code, words, renewals]);
  }
  check("the TypeScript then does all of it, once", woken.some(r => r.id === nap) && kept === "refresh-1" && renewals.join() === "ts" && JSON.stringify(await told()) === JSON.stringify(["Owner response: Declined.\nnot now", "Your poster is ready."]), [woken.length, kept, renewals, await told()]);

  socks.discord![0].send(JSON.stringify({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { id: "7001", channel_id: "101", content: "how many?", author: { id: "202", username: "sky" } } }));
  socks.slack![0].send(JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { team_id: "TEAM", event: { type: "message", channel_type: "channel", ts: "101.1", user: "UMATE", channel: "C1", text: "<@UBOT> how many?" } } }));
  await until("both answers", () => posts.length >= 2); await Bun.sleep(2000); check("one Slack and one Discord message get one answer each", JSON.stringify([...posts].sort()) === JSON.stringify(["ts discord answer from TypeScript", "ts slack answer from TypeScript"]), posts);

  // Logins that are refused.
  check("off: a call after the TypeScript renewed uses the new login", (await tool("mcp__made_up__ping", {})).includes("pong") && renewals.length === 1, [outputs, renewals]);
  renewals.length = 0; valid = "elsewhere"; let said = await tool("mcp__made_up__ping", {});
  check("off: a refused call says why and never renews", said.includes(MOVED) && !renewals.length, [said, renewals]);
  let tried = await api("mcp/servers/made_up/test", {}); check("off: so does the settings page's test", tried.ok === false && String(tried.error).includes(MOVED) && !renewals.length, [tried, renewals]);
  const during = async (what: string, f: () => Promise<unknown>) => { next = `turn-${what}`; token("stale", next, 5); valid = "elsewhere"; renewals.length = 0; onRefuse = renew; return f(); };
  said = await during("call", () => tool("mcp__made_up__ping", {})) as string; check("off: a login renewed during a refused call is picked up", said.includes("pong") && renewals.join() === "ts", [said, renewals]);
  tried = await during("test", () => api("mcp/servers/made_up/test", {})) as any; check("off: and during a refused test", tried.ok === true && renewals.join() === "ts", [tried, renewals]);
  await stop(); token("stale", "refresh-x", -100); valid = "elsewhere"; renewals.length = 0; refused = 0; await start(settings); await until("the refused connection", async () => refused > 0 && JSON.stringify(await mcp()).includes(MOVED)); await Bun.sleep(1500);
  check("off: connecting with an ended login doesn't renew it", !renewals.length && saved().refresh_token === "refresh-x", [renewals, await mcp()]);
  await stop(); await during("connect", () => start(settings)); await until("the renewed connection", async () => JSON.stringify(await mcp()).includes("connected")); check("off: a login renewed while connecting is picked up", renewals.join() === "ts", [renewals, await mcp()]);

  // Scheduled jobs.
  mkdirSync(join(home, "cron"), { recursive: true }); const jobs = JSON.stringify({ jobs: [{ id: "j1", name: "daily", prompt: "x", schedule: { kind: "interval", minutes: 5, display: "every 5m" }, enabled: true, state: "scheduled", next_run_at: "2020-01-01T00:00:00Z" }] }); writeFileSync(join(home, "cron/jobs.json"), jobs);
  const left: string[] = []; for (const args of [{ action: "create", prompt: "x", preset: "Team", schedule: "1h" }, ...["edit", "pause", "resume", "remove", "run"].map(action => ({ action, job_id: "j1", name: "y" }))]) { const got = await tool("cronjob_manage", args); if (!/Nothing (changed|ran)/.test(got)) left.push(got); }
  check("off: scheduled jobs can't be changed or run", !left.length && readFileSync(join(home, "cron/jobs.json"), "utf8") === jobs, left); check("off: but they can be listed", (await tool("cronjob_manage", { action: "list" })).includes("daily"), outputs);

  // The owner answers in Blood's Portal.
  const chat = await db.selectFrom("sessions").selectAll().where("source", "=", "slack").executeTakeFirstOrThrow(), first = await db.selectFrom("messages").select("id").where("session_id", "=", chat.id).where("role", "=", "user").executeTakeFirstOrThrow();
  const slack = JSON.stringify({ source: "slack", chat: chat.chat_id, user: "UMATE", account: "default", generation: null, message: first.id, thread: "101.1", external: { id: "101.1", workspace: "TEAM", bot: "UBOT" } });
  const answer = (id: string, kind: string) => kind === "instruct" ? api(`owner-requests/${id}/instruction`, form("tell them")) : api(`owner-requests/${id}`, { decision: kind, text: kind === "reply" ? "just a note" : "", ...(kind === "reply" ? { private_reply: true } : {}) });
  for (const [place, session, origin] of [["portal", member.id, portal], ["slack", chat.id, slack]] as const) {
    for (const [kind, want, end] of [["accept", ["✅ accepted, i’m on it", "Your poster is ready."], "sent"], ["decline", ["Owner response: Declined."], "sent"], ["reply", [], "private"], ["instruct", ["Come by at noon."], "sent"]] as const) {
      const id = crypto.randomUUID(), what = `${place}-${kind}`; await request(id, session, origin); posts.length = 0; const had = (await told()).length, r = await answer(id, kind);
      if (kind === "accept" || kind === "instruct") await until(`${what} to hand back`, async () => (await state(id)).handback !== null); await Bun.sleep(1500);
      const early = [posts.length, (await told()).length - had, (await state(id)).delivery]; await modules.flushReplies(); await modules.flushReplies();
      const got = place === "portal" ? (await told()).slice(had) : posts.map(p => p.replace("ts slack ", ""));
      check(`off: ${what} is saved, and the TypeScript sends it once`, r.status === 200 && !early[0] && !early[1] && JSON.stringify(got) === JSON.stringify(want) && (await state(id)).delivery === end, [r.status, r.message ?? r.error, early, got, (await state(id)).delivery]);
    }
  }
  unlock(); unlock = undefined; const open: unknown[] = [];
  for (const [place, session, origin] of [["portal", member.id, portal], ["slack", chat.id, slack]] as const) for (const kind of ["accept", ...(place === "slack" ? ["instruct"] : ["instruct"])]) { const id = crypto.randomUUID(); await request(id, session, origin); const r = await answer(id, kind); if (r.status !== 501 || (await state(id)).decision !== null) open.push([place, kind, r.status, (await state(id)).decision]); }
  check("off: with no TypeScript running, an answer that needs sending is refused and stays open", !open.length, open);

  // Turns the TypeScript saved for its own next start, in the shape it saves them.
  const talk = await db.selectFrom("sessions").selectAll().where("source", "=", "discord").executeTakeFirstOrThrow(), RESUMES = "resume_turn:";
  const leave = async () => {
    for (const [s, user, external] of [[chat, "UMATE", { id: "101.1", workspace: "TEAM", bot: "UBOT" }], [talk, "202", { id: "7001", workspace: null, bot: "900" }]] as const) {
      const route = { source: s.source, chat: s.chat_id, user, account: "default", generation: null, message: first.id, thread: s.source === "discord" ? "7001" : null, external, session: s.id };
      await store.setKv(`${RESUMES}${s.id}`, JSON.stringify({ accountId: "default", platform: s.source, chatId: s.chat_id, userId: user, replyThread: route.thread, continuation: JSON.stringify(route) }));
    }
    return JSON.stringify(await store.kvWithPrefix(RESUMES));
  };
  // And two of its Portal turns: the owner's, and one in Ann's chat.
  const mine = await store.createSession({ source: "portal", chatId: "mine", userId: "owner", accountId: "default", title: "Mine" }), hers = await store.createSession({ source: "portal", chatId: "hers", userId: "member", accountId: "ann", title: "Hers" });
  if (scope !== null) await store.setKv(`portal:work-scope:${hers.id}`, scope);
  const answers = async (id: string) => (await db.selectFrom("messages").select("content").where("session_id", "=", id).where("role", "=", "assistant").orderBy("id").execute()).map((r: any) => r.content);
  const leavePortal = async () => { for (const [s, user] of [[mine, "owner"], [hers, "member"]] as const) {
    const row = await store.appendMessage({ sessionId: s.id, role: "user", content: "count the posters", sender: { type: "user", id: user } });
    const route = { source: "portal", chat: s.chat_id, user, account: s.account_id, generation: null, message: row.id, thread: null, external: null, profile: scope, session: s.id };
    await store.setKv(`${RESUMES}${s.id}`, JSON.stringify({ accountId: s.account_id, platform: "portal", chatId: s.chat_id, userId: user, ...(s === hers ? { continuation: JSON.stringify(route) } : {}) }));
  } };
  await leavePortal(); const kept_turns = await leave(); posts.length = 0;

  // Nobody holds the lock now, so only the setting keeps Blood from running the overdue job above.
  await stop(); await start(settings); await Bun.sleep(2000); let free = true; try { lockSupervisor(home)(); } catch { free = false; }
  check("off: with no TypeScript running, an overdue job still doesn't fire and the TypeScript can still start", free && readFileSync(join(home, "cron/jobs.json"), "utf8") === jobs && !log().includes("cron: running"), [free, readFileSync(join(home, "cron/jobs.json"), "utf8")]);

  check("off: turns saved for the next start are neither run nor removed, and Blood opens no connection", JSON.stringify(await store.kvWithPrefix(RESUMES)) === kept_turns && !posts.length && socks.slack!.length === 1 && socks.discord!.length === 1, [await store.kvWithPrefix(RESUMES), posts, socks.slack!.length, socks.discord!.length]);

  // Read-only wins over every other setting. The overdue job, a login about to end and a snoozed chat are all there to be touched.
  await stop(); await db.deleteFrom("owner_requests").execute(); renewals.length = 0; refused = 0; valid = "elsewhere"; next = "refresh-ro"; token("good", next, 5); const quiet = await waiting(), open_sockets = socks.slack!.length + socks.discord!.length, from = log().length;
  await start({ ...settings, NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_READ_ONLY: "1" }); await Bun.sleep(4000); let unheld = true; try { lockSupervisor(home)(); } catch { unheld = false; }
  check("read-only: with every other setting on, no job, login, chat, answer or connection is touched and the lock stays free", unheld && log().slice(from).includes("background work: off") && !log().slice(from).includes("cron: running") && readFileSync(join(home, "cron/jobs.json"), "utf8") === jobs && !renewals.length && !refused && saved().refresh_token === "refresh-ro"
    && socks.slack!.length + socks.discord!.length === open_sockets && (await store.getSession(quiet))!.snoozed_until !== null && (await state("w1")).delivery === "queued" && (await state("w2")).delivery === "compose", [unheld, renewals, refused, log().slice(from)]);
  check("read-only: saved turns stay too", JSON.stringify(await store.kvWithPrefix(RESUMES)) === kept_turns && !posts.length, [await store.kvWithPrefix(RESUMES), posts]);
  check("read-only: a new message is refused", (await api("sessions", form("hello"))).status === 403);

  // On its own with the setting, Blood does the work. This also shows the checks above can fail.
  for (const row of await store.kvWithPrefix(RESUMES)) await store.deleteKv(row.key);
  await stop(); modules.stop(); await until("the TypeScript to leave", () => !socks.slack!.length && !socks.discord!.length); await db.deleteFrom("owner_requests").execute(); renewals.length = 0; next = "refresh-on"; valid = "good"; token("good", next, 5);
  await start({ ...settings, NAKO_BLOOD_CRON: "", NAKO_BLOOD_BACKGROUND: "1" }); let refusedLate = false; try { lockSupervisor(home)(); } catch { refusedLate = true; }
  check("on, with cron unset: a TypeScript Nako that starts later is refused", refusedLate); await stop(); let freed = true; try { lockSupervisor(home)(); } catch { freed = false; }
  check("on: once Blood stops, the TypeScript can start again", freed); renewals.length = 0; next = "refresh-on"; valid = "good"; token("good", next, 5);
  const had = (await told()).length, late = await waiting(); await leavePortal(); await leave(); posts.length = 0; await start({ ...settings, NAKO_BLOOD_BACKGROUND: "1" }); await until("Blood to do the work", async () => (await state("w1")).delivery === "sent" && (await state("w2")).delivery === "sent" && renewals.length > 0 && socks.slack!.length === 1 && socks.discord!.some(s => s.data.ready)); await Bun.sleep(1500);
  let held = false; try { lockSupervisor(home)(); } catch { held = true; } check("on: Blood runs the scheduled jobs and keeps the TypeScript out", held && log().includes("cron: running") && readFileSync(join(home, "cron/jobs.json"), "utf8") !== jobs, [held]);
  check("on: Blood alone renews, wakes, delivers and connects", log().includes("background work: on") && renewals.join() === "blood" && (await store.getSession(late))!.snoozed_until === null && (await told()).length === had + 2, [renewals, (await told()).slice(had)]);
  await until("the saved turns' answers", () => posts.length >= 2); await Bun.sleep(1500);
  check("on: Blood goes on with the turns the TypeScript saved, once each", JSON.stringify([...posts].sort()) === JSON.stringify(["blood discord answer from Blood", "blood slack answer from Blood"]) && !(await store.kvWithPrefix(RESUMES)).length, [posts, await store.kvWithPrefix(RESUMES)]);

  check("on: Blood goes on with the TypeScript's Portal turns, the owner's and a member's, once each", JSON.stringify([await answers(mine.id), await answers(hers.id)]) === JSON.stringify([["answer from Blood"], ["answer from Blood"]]), [await answers(mine.id), await answers(hers.id), log().slice(-800)]);

  // And back: Blood stops while the model is still working on all of them, and the TypeScript goes on with them.
  posts.length = 0;
  socks.discord![0].send(JSON.stringify({ op: 0, s: 3, t: "MESSAGE_CREATE", d: { id: "7002", channel_id: "101", content: 'CALL spawn_thread {"brief":"HOLD the depot"} END', author: { id: "202", username: "sky" } } }));
  socks.slack![0].send(JSON.stringify({ type: "events_api", envelope_id: "e2", payload: { team_id: "TEAM", event: { type: "message", channel_type: "channel", ts: "102.1", thread_ts: "101.1", user: "UMATE", channel: "C1", text: '<@UBOT> HOLD CALL spawn_thread {"brief":"count boxes"} END' } } }));
  // The Slack chat is busy when its worker is done, and the Discord chat's worker is still at it.
  await until("Blood to be mid-turn in both chats and a worker", () => holding === 3); await Bun.sleep(2000);
  // The member's chat gets no login here, so her turn starts from a saved one that a second start picks up.
  await api(`sessions/${mine.id}/messages`, form("HOLD count again")); await until("Blood to be mid-turn in the owner's chat", () => holding === 4); await stop();
  const paused = await store.kvWithPrefix(RESUMES); check("back: Blood saves all three turns and the worker's, and says nothing", paused.length === 4 && !posts.length && (await answers(mine.id)).length === 1, [paused, posts, await answers(mine.id), log().slice(-600)]);
  const found = await db.selectFrom("messages").select(["session_id", "display_kind"]).where("content", "like", "[Private worker % returned success.%answer from Blood").execute(); check("back: findings that waited are saved once, hidden, in the chat that asked", found.length === 1 && found[0]!.session_id === chat.id && found[0]!.display_kind === "handoff_hidden", found);
  await store.appendMessage({ sessionId: hers.id, role: "user", content: "HOLD count again", sender: { type: "user", id: "member" } });
  for (const row of paused) await store.deleteKv(row.key); await store.setKv(`${RESUMES}${hers.id}`, JSON.stringify({ accountId: "ann", platform: "portal", chatId: "hers", userId: "member", continuation: JSON.stringify({ source: "portal", chat: "hers", user: "member", account: "ann", generation: null, message: 1, thread: null, external: null, profile: scope, session: hers.id }) }));
  await start({ ...settings, NAKO_BLOOD_BACKGROUND: "1" }); await until("Blood to be mid-turn in the member's chat", () => holding === 5); await stop();
  check("back: so does a member's turn, cut off a second time", (await store.kvWithPrefix(RESUMES)).map(r => r.key).join() === `${RESUMES}${hers.id}` && (await answers(hers.id)).length === 1, [await store.kvWithPrefix(RESUMES), await answers(hers.id)]);
  for (const row of paused) await store.setKv(row.key, row.value);
  unlock = lockSupervisor(home); modules.start(); runtime.verifyRequest = modules.verifyRequest.bind(modules); runtime.workSink = (platform: string, id: string, thread: string | null, _account: string, workspace: any) => platform === "portal" ? {} : modules.sink(platform, id, thread, workspace);
  const since = picked.length, resumed = await runtime.resumePaused((platform: string, id: string, thread?: string | null) => platform === "portal" ? {} : modules.sink(platform, id, thread)); await until("the TypeScript's answers", async () => posts.length >= 3 && (await answers(mine.id)).length > 1 && (await answers(hers.id)).length > 1); await Bun.sleep(1500);
  check("back: the TypeScript goes on with all five, and answers the worker's findings too, once each", resumed.length === 5 && JSON.stringify([(await answers(mine.id)).slice(1), (await answers(hers.id)).slice(1)]) === JSON.stringify([["answer from TypeScript"], ["answer from TypeScript"]]) && JSON.stringify([...posts].sort()) === JSON.stringify(["ts discord answer from TypeScript", "ts discord answer from TypeScript", "ts slack answer from TypeScript"]) && !(await store.kvWithPrefix(RESUMES)).length, [resumed, posts, await answers(mine.id), await answers(hers.id), await store.kvWithPrefix(RESUMES)]);
  check("back: its Slack turn reads the findings that waited, as the teammate", picked.filter(p => p.session.id === chat.id && p.requesterId === "UMATE" && p.continuation && p.history.some((m: any) => m.content?.includes("answer from Blood") && m.content.startsWith("[Private worker"))).length === 1, picked.map(p => [p.session.id, p.requesterId, p.history.length]));
  // Who each turn is for, as the TypeScript's own policy sees it. Ann is named by her account.
  const seen = picked.slice(since).map(turn => { const p = policies.get(turn) ?? {}, { session, requesterId } = turn, who = session.source === "portal" && requesterId === "member" ? session.account_id : requesterId, told = JSON.stringify(p.turnContext ?? "");
    return { source: session.source, who, hidden: !!session.hidden, team: p.teamWorkspace === true && p.guest === undefined && !!p.coworker && !!p.disabledTools?.has("secret_share") && told.includes(who) && !told.includes("UOWNER") && !told.includes(OWNER), owner: p.guest === false && !p.teamWorkspace && !p.coworker, refused: p.refused }; });
  const others = seen.filter(t => t.who !== "owner"), owners = seen.filter(t => t.who === "owner");
  check("back: the TypeScript's own policy gives each teammate's saved turn their access, never the owner's", others.length === 5 && others.filter(t => t.hidden).length === 1 && others.some(t => t.who === "ann") && others.every(t => t.team && !t.owner), seen);
  check("back: and only the owner's own chat gets the owner's", owners.length === 1 && owners[0]!.owner && owners[0]!.source === "portal", seen);

  // A tool cut off in a Portal chat: Blood starts again, tells the model why it ended, and doesn't run it a second time.
  modules.stop(); unlock(); unlock = undefined; await until("the TypeScript to leave again", () => !socks.slack!.length && !socks.discord!.length);
  const marks = join(home, "tool-ran"), count = (await answers(mine.id)).length; outputs.length = 0; await start({ ...settings, NAKO_BLOOD_BACKGROUND: "1" });
  await api(`sessions/${mine.id}/messages`, form(`CALL terminal ${JSON.stringify({ command: `echo began >> ${marks}; sleep 6; echo ended >> ${marks}` })} END`)); await until("the tool to run", () => existsSync(marks)); await stop();
  await start({ ...settings, NAKO_BLOOD_BACKGROUND: "1" }); await until("the answer after the cut tool", async () => (await answers(mine.id)).filter((a: any) => a).length > count); await Bun.sleep(7000);
  check("a Portal tool a restart cuts off isn't run again, and the model is told why it ended", readFileSync(marks, "utf8") === "began\n" && outputs.join().includes("stopped because Nako restarted before it finished") && (await answers(mine.id)).at(-1) === "answer from Blood" && !(await store.kvWithPrefix(RESUMES)).length, [readFileSync(marks, "utf8"), outputs, await answers(mine.id), log().slice(-800)]);
  check("Slack and Discord turned down no call", rejected.length === 0, rejected.slice(0, 8));
} catch (e) { check("it ran to the end", false, String((e as Error).stack)); }
finally { blood?.kill("SIGKILL"); modules.stop(); unlock?.(); await fake.stop(true); if (bad) console.log("Blood's log:", log().slice(-1200)); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
