/**
 * The TypeScript modules and a built Blood server both deliver the same queued owner answers from one made-up database, against fakes on this
 * machine. Every answer must arrive exactly once. Then Blood is killed in the middle of a post, which must never be repeated.
 * It exits 1 when something is wrong, and 2 when one server sent too little to judge.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/: bun compare/deliver.ts <server binary> [rounds] [answers of each kind]
 * Every person, token and message is made up.
 */
import "./offline.ts";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../agent/src/db/database.ts";
import { portalScope } from "../../portal/server/gateway/delegation/slack-profiles.ts";
import { createDiscord } from "../../portal/server/gateway/modules/discord/index.ts";
import { ModuleHost } from "../../portal/server/gateway/modules/host.ts";
import { createSlack } from "../../portal/server/gateway/modules/slack/index.ts";
import { NakoRuntime } from "../../portal/server/gateway/runtime.ts";
import { discordFault, slackFault } from "./strict.ts";

const [binary, rounds, each] = [process.argv[2]!, Number(process.argv[3] ?? 12), Number(process.argv[4] ?? 200)];
const home = join(mkdtempSync(join(tmpdir(), "nako-deliver-")), "home"); mkdirSync(home, { recursive: true });
const OWNER = "123456789012345678", PLACES = ["portal", "slack", "discord"], KINDS = ["notice", "queued", "result", "direct"];
type Post = { place: string; key: string; by: string };
let posts: Post[] = [], hold = "", held = 0, bad = 0, unsure = false; const socks: Record<string, any[]> = { slack: [], discord: [] };
const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1500)); };
const until = async (what: string, f: () => any, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await f()) return true; check(`waited for ${what}`, false); return false; };
const rejected: unknown[] = [];
const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req, server) {
  const path = new URL(req.url).pathname, by = (req.headers.get("user-agent") ?? "").startsWith("Bun") ? "ts" : "blood";
  if (req.headers.get("upgrade") === "websocket") return server.upgrade(req, { data: { name: path.includes("slack") ? "slack" : "discord" } }) ? undefined : new Response(null, { status: 400 });
  const raw = await req.text(); let body: any = {}; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
  // Notices all read the same, so posts are told apart by the id each answer carries.
  const post = async (place: string, id: string, text: string) => {
    if (hold && text.includes(hold)) { held++; if (hold === "lost") { await Bun.sleep(60_000); return; } }
    posts.push({ place, key: id, by }); if (hold && text.includes(hold)) await Bun.sleep(60_000);
  };
  if (path.startsWith("/discord/")) {
    const turnDown = (status: number) => { rejected.push([by, req.method, path, status, raw]); return Response.json({ message: "Invalid" }, { status }); };
    if (path === "/discord/channels/101" && req.method === "GET") return Response.json({ id: "101", type: 1, recipients: [{ id: "202", username: "sky" }] });
    if (path === "/discord/channels/101/typing") return new Response(null, { status: 204 });
    if (path !== "/discord/channels/101/messages" || req.method !== "POST") return turnDown(404);
    if (discordFault(req.headers.get("content-type") ?? "", body)) return turnDown(400);
    await post("discord", String(body.nonce ?? ""), String(body.content)); return Response.json({ id: String(9000 + posts.length), channel_id: "101" });
  }
  if (path.startsWith("/slack/")) {
    const user = body.user ?? body.users ?? "UMATE", method = path.slice(7), fault = slackFault(method, (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded"), body);
    if (fault) { rejected.push([by, method, fault, raw]); return Response.json({ ok: false, error: fault }); }
    if (method === "chat.postMessage") await post("slack", String(body.client_msg_id ?? ""), String(body.text));
    return Response.json({ ok: true, ...({
      "auth.test": { team_id: "TEAM", user_id: "UBOT", bot_id: "BSELF" }, "apps.connections.open": { url: `ws://127.0.0.1:${fake.port}/slack-socket` },
      "users.info": { user: { id: user, name: "x", real_name: "Mira Lee", team_id: "TEAM", is_bot: false, deleted: false, is_restricted: false, is_ultra_restricted: false } },
      "conversations.info": { channel: { id: body.channel, is_member: true, is_shared: false, is_ext_shared: false, is_im: false, is_mpim: false, is_private: true, is_channel: true } },
      "conversations.members": { members: ["UOWNER", "UMATE"] }, "conversations.open": { channel: { id: "D7" } }, "conversations.history": { messages: [] }, "conversations.replies": { messages: [] }, "chat.postMessage": { ts: `900.${posts.length}` },
    } as any)[method] });
  }
  return new Response(null, { status: 404 });
}, websocket: {
  open(ws: any) { socks[ws.data.name]!.push(ws); ws.send(JSON.stringify(ws.data.name === "slack" ? { type: "hello" } : { op: 10, d: { heartbeat_interval: 41250 } })); },
  message(ws: any, m) { const v = JSON.parse(String(m)); if (v.op === 2) { ws.data.ready = true; ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "S", resume_gateway_url: `ws://127.0.0.1:${fake.port}/discord-socket`, user: { id: "900" } } })); } if (v.op === 1) ws.send('{"op":11}'); },
  close(ws: any) { socks[ws.data.name] = socks[ws.data.name]!.filter(s => s !== ws); },
} });
const base = `http://127.0.0.1:${fake.port}`;
writeFileSync(join(home, ".env"), "OPENAI_API_KEY=fake\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n");
const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(join(home, "nako.db")) }), { store } = runtime, db = store.db;
const config: any = { model: { provider: "openai", default: "m" }, slack: { coworker_access: true, team_preset: "tp", default_profile: { team: "TEAM", permissions: "read" } },
  modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } }, discord: { enabled: true, settings: { my_account: OWNER } } } };
for (const [k, v] of Object.entries({ "config:default": config, "portal:model_presets": [{ id: "tp", name: "Team", pick: { provider: "openai", model: "m", effort: "low" } }],
  "access:default:slack-users": ["UOWNER", "UMATE"], "access:default:slack-admins": ["UOWNER"], "access:default:discord-users": ["202"], "access:default:discord-owners": [OWNER] })) await store.setKv(k, JSON.stringify(v));
await store.setKv("portal:role:ann", "user");
runtime.facade = { runTurn: async () => ({ text: "hello", outcome: "success" }) } as any;
let byTs = 0;
const modules = new ModuleHost({ runtime, modules: [createSlack({ apiUrl: `${base}/slack` }), createDiscord({ apiUrl: `${base}/discord`, gatewayUrl: `ws://127.0.0.1:${fake.port}/discord-socket` })], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
let blood: ReturnType<typeof spawn> | undefined;
const start = async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() }), port = probe.port; await probe.stop(true); const log = openSync(join(home, "../log"), "a");
  blood = spawn(binary, [], { cwd: home, stdio: ["ignore", log, log], env: { PATH: "/usr/bin:/bin", HOME: join(home, ".."), NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(home, "nako.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: base,
    NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_SLACK_API: `${base}/slack`, NAKO_BLOOD_DISCORD_API: `${base}/discord`, NAKO_BLOOD_DISCORD_GATEWAY: `ws://127.0.0.1:${fake.port}/discord-socket` } });
  await until("Blood", () => fetch(`http://127.0.0.1:${port}/api/me`, { headers: { authorization: "Bearer made-up" } }).then(() => true, () => false));
};
const stop = (how: NodeJS.Signals) => new Promise<void>(done => { blood!.once("exit", () => done()); blood!.kill(how); });
const uuid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const carried = (place: string, id: string) => place === "discord" ? id.replaceAll("-", "").slice(0, 25) : id;
let count = 0; const sessions: Record<string, any> = {}, members: string[] = [];
/** One answered request, waiting to be sent. Its id is also the id its post carries. */
const answer = (place: string, kind: string, n: number, words = "") => {
  const id = uuid(++count), s = place === "portal" ? { id: members[n]!, chat_id: `help-${n}` } : sessions[place], text = `${words}${kind} ${id}`;
  const origin = { source: place, chat: s.chat_id, user: place === "portal" ? "member" : place === "slack" ? "UMATE" : "202", account: place === "portal" ? "ann" : "default", generation: null, message: 1, noticeId: id,
    thread: place === "slack" ? "101.1" : null, external: place === "portal" ? null : place === "slack" ? { id: "101.1", workspace: "TEAM", bot: "UBOT" } : { id: "7001", workspace: null, bot: "900" } };
  return { id, session_id: s.id, origin: JSON.stringify(origin), requester: "Mira", place, ask: "x", created: count, answered: 2, delivery: kind,
    decision: kind === "queued" ? "decline" : kind === "direct" ? "reply" : "accept", response: kind === "notice" ? null : text, handback: kind === "direct" ? JSON.stringify({ message: text, files: [] }) : kind === "result" ? JSON.stringify({ message: text }) : null };
};
const states = async () => Object.fromEntries((await db.selectFrom("owner_requests").select(["id", "delivery"]).execute()).map(r => [r.id, r.delivery]));
try {
  modules.start();
  await until("the TypeScript to connect", () => socks.slack!.length === 1 && socks.discord!.some(s => s.data.ready)); await Bun.sleep(1000);
  socks.discord![0].send(JSON.stringify({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { id: "7001", channel_id: "101", content: "hi", author: { id: "202", username: "sky" } } }));
  socks.slack![0].send(JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { team_id: "TEAM", event: { type: "message", channel_type: "channel", ts: "101.1", user: "UMATE", channel: "C1", text: "<@UBOT> hi" } } }));
  await until("both chats to be answered", () => posts.length === 2);
  for (const place of ["slack", "discord"]) sessions[place] = await db.selectFrom("sessions").selectAll().where("source", "=", place as any).executeTakeFirstOrThrow();
  const { scope } = portalScope(config, "ann", true, {} as any) as any;
  for (let n = 0; n < each; n++) { const s = await store.createSession({ source: "portal", chatId: `help-${n}`, userId: "member", accountId: "ann" }); members.push(s.id); if (scope !== null) await store.setKv(`portal:work-scope:${s.id}`, scope); }
  runtime.memberReply = () => { byTs++; };

  const totals: Record<string, { ts: number; blood: number }> = Object.fromEntries(PLACES.map(p => [p, { ts: 0, blood: 0 }]));
  for (let round = 1; round <= rounds; round++) {
    posts = []; byTs = 0; await db.deleteFrom("owner_requests").execute(); await db.deleteFrom("messages").where("session_id", "in", members).execute();
    const rows = Array.from({ length: each }, (_, n) => KINDS.flatMap(kind => PLACES.map(place => answer(place, kind, n)))).flat();
    // Blood looks for answers when it starts, all at once, while the TypeScript goes through its list one by one. So the rounds take turns:
    // the TypeScript leads, Blood leads by a lot, both begin together, Blood leads by a little. Two rounds are enough for both to send a share.
    await db.transaction().execute(async t => { for (let i = 0; i < rows.length; i += 200) await t.insertInto("owner_requests").values(rows.slice(i, i + 200) as any).execute(); });
    // Counted per platform, because Portal answers go out long before Discord has connected.
    const gone = async (place: string) => { const now = await states(); return rows.filter(r => r.place === place && !KINDS.includes(String(now[r.id]))).length; };
    const [leader, share] = ([["the TypeScript", 0.3], ["Blood", 0.4], ["nobody", 0], ["Blood", 0.05]] as const)[(round - 1) % 4]!; let led = 0;
    const lead = () => until(`${leader} to lead on every platform`, async () => { const all = await Promise.all(PLACES.map(gone)); led = all.reduce((a, b) => a + b, 0); return all.every(n => n >= each * KINDS.length * share); }, 60_000);
    let begin: Promise<void>, flushing: Promise<unknown>;
    if (leader === "the TypeScript") { flushing = modules.flushReplies(); await lead(); begin = start(); }
    else { begin = start(); if (share) await lead(); flushing = modules.flushReplies(); }
    await begin; await flushing;
    await until(`round ${round} to settle`, async () => !Object.values(await states()).some(s => ["notice", "queued", "result", "direct", "notifying", "sending"].includes(String(s))), 120_000); await Bun.sleep(1500);
    const said = await db.selectFrom("messages").select(["session_id", "content"]).where("session_id", "in", members).where("role", "=", "assistant").execute();
    const now = await states(), got: Record<string, number> = {};
    for (const p of posts) got[`${p.place} ${p.key}`] = (got[`${p.place} ${p.key}`] ?? 0) + 1;
    const wrong: string[] = []; let twice = 0, lost = 0;
    for (const r of rows) {
      const n = r.place !== "portal" ? got[`${r.place} ${carried(r.place, r.id)}`] ?? 0
        : said.filter(m => m.session_id === r.session_id && (r.delivery === "notice" ? m.content?.startsWith("✅") : m.content?.includes(r.id))).length;
      if (n > 1) twice++; if (n < 1) lost++;
      if (n !== 1 || now[r.id] !== (r.delivery === "notice" ? "private" : "sent")) wrong.push(`${r.place} ${r.delivery} x${n} ${now[r.id]}`);
    }
    for (const place of ["slack", "discord"]) for (const p of posts.filter(p => p.place === place)) totals[place]![p.by as "ts"]++;
    totals.portal!.ts += byTs; totals.portal!.blood += said.length - byTs;
    check(`round ${round}: ${rows.length} answers each arrive once (${twice} twice, ${lost} lost; ${leader} led, with ${led} gone before the other began)`, wrong.length === 0, [...new Set(wrong)].slice(0, 12));
    await stop("SIGTERM");
  }
  const least = rounds * each * KINDS.length * 0.05;
  // A small share isn't a fault, but then the rounds say little about both servers going for the same answers.
  const thin = PLACES.filter(p => totals[p]!.ts < least || totals[p]!.blood < least);
  if (thin.length) { unsure = true; console.log("UNSURE one server sent too few answers to judge", thin.join(", "), JSON.stringify(totals)); } else check(`each server sent a real share on every platform ${JSON.stringify(totals)}`, true);

  // Blood dies after claiming an answer. Whether its post arrived or not, nobody may send it again.
  for (const how of ["lost", "arrived"]) for (const place of ["slack", "discord"]) {
    posts = []; held = 0; hold = how; await db.deleteFrom("owner_requests").execute(); const row = answer(place, "queued", 0, `${how} `);
    await start(); await db.insertInto("owner_requests").values(row as any).execute();
    await until("Blood to post", () => held > 0, 70_000); await stop("SIGKILL"); const between = (await states())[row.id]; hold = "";
    await modules.flushReplies(); const early = (await states())[row.id];
    await db.updateTable("owner_requests").set({ attempt: Date.now() / 1000 - 200 } as any).execute();
    await start(); await Bun.sleep(1500); await modules.flushReplies(); await Bun.sleep(1500); const after = (await states())[row.id]; await stop("SIGTERM");
    check(`${place}: killed while posting (${how}), it is never sent again and ends unconfirmed`, between === "sending" && early === "sending" && after === "uncertain" && posts.length === (how === "arrived" ? 1 : 0), [between, early, after, posts]);
  }
  check("Slack and Discord turned down no call", rejected.length === 0, rejected.slice(0, 8));
} finally { blood?.kill("SIGKILL"); modules.stop(); await fake.stop(true); if (bad) console.log("Blood's log:", readFileSync(join(home, "../log"), "utf8").slice(-900)); }
console.log(bad, "wrong", unsure ? "but inconclusive" : ""); process.exit(bad ? 1 : unsure ? 2 : 0);
