/**
 * Replays made-up Slack events through the TypeScript and Blood connections and compares who gets a turn, in which chat,
 * with what text, and what is logged, posted and marked as seen.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/:
 *   bun compare_access/slack_route.ts /tmp/route.jsonl 2000 && blood run --release nako_compare_access.main -- /tmp/route.jsonl
 *
 * Every identity is invented and Slack is faked in memory. Files, link codes and draft channels aren't ported, so no case uses them.
 */
import "../compare/offline.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "./checkout.ts";
const { slackSettings } = await load("agent/src/config/index.ts");
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { profileScope, slackProfile } = await load("portal/server/gateway/delegation/slack-profiles.ts");
const { SlackTransport } = await load("portal/server/gateway/modules/slack/transport.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");
const { slackHost } = await load("portal/server/gateway/tests/slack-host.ts");

let seed = Number(process.argv[4] ?? 5);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");

let socket: any;
(globalThis as any).WebSocket = class extends EventTarget {
  static OPEN = 1; readyState = 1;
  constructor(_url: string) { super(); socket = this; }
  send() {}
  close() {}
};
/** Everything here is in memory, so a run of empty event loop turns means the work is over. */
let calls = 0;
async function settle() {
  for (let quiet = 0, last = calls; quiet < 40; quiet++) {
    await new Promise(resolve => setImmediate(resolve));
    if (calls !== last) { quiet = 0; last = calls; }
  }
}
const key = (method: string, b: Record<string, any>) => method === "conversations.replies" ? `${method} ${b.channel} ${b.ts}` : `${method} ${b.user ?? b.users ?? b.channel ?? ""}`;
const home = mkdtempSync(join(tmpdir(), "nako-route-"));
const out: string[] = [], tally: Record<string, number> = {};
const quietly = { log: console.log, error: console.error };
console.log = console.error = () => {};

for (let n = Number(process.argv[3] ?? 2000); n > 0; n--) {
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  const { store } = runtime;
  const config: any = {
    slack: { ...(chance(.97) && { coworker_access: true }), ...(chance(.97) && { default_profile: { team: chance(.97) ? "TEAM" : "TZ", permissions: "Ordinary work." } }), free_response_channels: "CFREE, C9",
      ...(chance(.3) && { people: [{ slack_id: "UA", portal_account: "ann", permissions: "Totals" }] }), ...(chance(.15) && { work_channels: pick([["C1"], ["CFREE"]]) }), ...(chance(.3) && { channel_prompts: { C1: "Units" } }) },
    modules: { slack: { enabled: chance(.98), settings: { my_account: "UOWN" } } },
  };
  await runtime.config.set(config);
  const c = await runtime.config.get();
  await store.setKv("access:default:slack-users", JSON.stringify(["UA", "UB", "UOUT", "UOWN"].filter(() => chance(.95))));
  await store.setKv("access:default:slack-admins", JSON.stringify(chance(.95) ? ["UOWN"] : []));
  if (chance(.05)) await store.setKv("access:default:slack-blocked", JSON.stringify([pick(["UA", "UOWN"])]));
  await store.setKv("portal:role:ann", pick(["user", "user", "former"]));
  if (chance(.4)) await store.setKv("portal:chat-bindings", JSON.stringify({ revision: 1, links: [{ platform: "slack", user_id: "UA", account_id: "ann", token: hex(32) }], codes: [], failures: [] }));
  if (chance(.15)) await store.setKv("slack_names:default", JSON.stringify(pick([["@Beep Boop"], [], ["zoë"]])));

  const table: Record<string, any> = {};
  for (const id of ["UA", "UB", "UOWN", "UOUT", "UNEW"]) {
    const u: any = { id, name: id.toLowerCase(), team_id: id === "UOUT" ? "TOTHER" : "TEAM", is_bot: false, deleted: false, is_restricted: false, is_ultra_restricted: false,
      ...(chance(.7) && { tz: pick(["America/Los_Angeles", "Europe/Paris", "Asia/Kolkata", "America/Hermosillo", "UTC", "No/Zone", ""]) }),
      ...(chance(.5) && { real_name: `Real ${id}` }), ...(chance(.5) && { profile: { display_name: pick(["", "Alex", "!link x"]) } }) };
    if (chance(.08)) Object.assign(u, pick<any>([{ deleted: true }, { is_bot: true }, { is_restricted: true }, { is_ultra_restricted: true }, { is_stranger: true }, { is_restricted: undefined }, { is_app_user: true }, { team_id: undefined }, { is_stranger: "no" }]));
    table[`users.info ${id}`] = chance(.98) ? { ok: true, user: u } : { ok: false };
    table[`conversations.open ${id}`] = { ok: true, channel: { id: chance(.95) ? `D${id}` : "D9" } };
  }
  const past = (ts: string, thread?: string) => {
    const user = pick(["UA", "UB", "UBOT", "UNEW", "UOUT"]);
    return { ts, user, text: pick(["total 42", "see /skill:x", "!link code", "long ".repeat(200), "<@UBOT> look", "é “quoted”"]), ...(user === "UBOT" && { bot_id: "BSELF" }), ...(chance(.08) && { bot_id: "BX" }), ...(chance(.05) && { subtype: "channel_join" }), ...(thread && { thread_ts: thread }) };
  };
  const channels = ["C1", "CFREE", "G2"];
  for (const id of channels) {
    const info: any = { id, is_channel: id !== "G2", is_group: id === "G2", is_member: true, is_im: false, is_mpim: false, is_private: id === "G2", is_shared: false, is_ext_shared: false };
    if (chance(.1)) Object.assign(info, pick<any>([{ is_shared: true }, { is_ext_shared: true }, { is_member: false }, { is_mpim: true }, { is_private: undefined }, { is_im: true }]));
    table[`conversations.info ${id}`] = { ok: true, channel: info };
    table[`conversations.members ${id}`] = { ok: true, members: ["UA", "UB", "UOWN", "UOUT"].filter(() => chance(.95)) };
    table[`conversations.history ${id}`] = chance(.93) ? { ok: true, messages: Array.from({ length: Math.floor(rnd() * 20) }, (_, i) => past(`${10 + i}.1`, chance(.1) ? "10.1" : undefined)) } : pick([{ ok: false, error: "channel_not_found" }, { ok: false, error: "ratelimited" }]);
    for (const root of ["50.1", "60.1"]) if (chance(.9)) table[`conversations.replies ${id} ${root}`] = { ok: true, messages: [past(root), ...Array.from({ length: Math.floor(rnd() * 6) }, (_, i) => past(`${70 + i}.1`, root))] };
  }

  const make = (ts: string, before?: any) => {
    const user = before && chance(.8) ? before.user : pick(["UA", "UA", "UA", "UB", "UOWN", "UOWN", "UOUT", "UNEW"]);
    const channel = before && chance(.8) ? before.channel : pick(["C1", "C1", "CFREE", "CFREE", "G2", `D${user}`]);
    const dm = channel.startsWith("D");
    const said = pick(["is prod up?", "nako, is prod up?", "hey beep boop", "sounds good", "zoë look", "nakotoba", "cancel that", "stop", "actually use blue", "/etc is full", "/status now", "!model fast", "<@UB> see this", "hey <@UB> hi", "!link soon", "docs.google.com/spreadsheets/d/x", "", "also https://x.test"]);
    const text = !dm && chance(.55) ? pick([`<@UBOT> ${said}`, `<@UBOT> ${said}`, `${said} <@UBOT>`]) : said;
    const kind = !dm && text.includes("<@UBOT>") && chance(.15) ? "app_mention" : "message";
    const thread = before && chance(.4) ? before.thread_ts ?? before.ts : chance(.35) ? pick(["50.1", "60.1", "900.1"]) : undefined;
    const e: any = { type: kind, channel, user, ts, text, ...(thread && { thread_ts: thread }), ...(thread && chance(.4) && { parent_user_id: pick(["UBOT", "UA"]) }) };
    if (!(kind === "app_mention" && chance(.7))) e.channel_type = dm ? "im" : channel === "G2" ? "group" : "channel";
    if (chance(.06)) Object.assign(e, pick<any>([{ channel_type: "mpim" }, { channel_type: "im" }, { bot_id: "B1" }, { app_id: "A1" }, { subtype: "channel_join" }, { subtype: "thread_broadcast" }, { user: "UBOT" }, { user: undefined }, { ts: "5" }, { channel_type: undefined }]));
    return e;
  };
  const first = make("100.1");
  const events = [first]; if (chance(.6)) events.push(chance(.15) ? { ...first } : make("100.2", first));
  const team = chance(.97) ? "TEAM" : "TZ", hold = chance(.5);

  // Chats and posts from before, so replies under them continue the right one.
  const person = first.user && /^U/.test(first.user) ? first.user : "UA", place = first.channel, inDm = place.startsWith("D");
  let suffix = inDm ? `:owner:${person}` : `:owner-channel:${person}`;
  if (person !== "UOWN") {
    const w = await new ChatBindings(store).workIdentity("slack", person).catch(() => null);
    suffix = `:${w?.token ?? "guest"}${profileScope(c, slackProfile(c, person, true), { channel: place }, person)}:${inDm ? "dm" : "team"}:${person}`;
  }
  const sessions = [];
  if (!inDm && chance(.3)) sessions.push(await store.createSession({ source: "slack", chatId: `${place}:${first.thread_ts ?? "40.1"}${suffix}`, chatType: "thread", userId: person }));
  if (chance(.25)) await store.setKv(`slack-reply:default:${place}:${first.thread_ts ?? "50.1"}`, pick([place, `${place}:40.1`, "C7:1.1"]));
  const log: any[] = [];
  if (chance(.3)) log.push({ kind: "message", channel: place, messageId: "40.1", userId: pick(["UA", "UB", "UNEW"]), text: "count widgets" }, { kind: "decision", channel: place, messageId: first.thread_ts ?? "50.1", targetId: "40.1", detail: "replied" });
  if (chance(.3)) log.push({ kind: "message", channel: place, threadId: first.thread_ts, messageId: "71.1", userId: person, text: "earlier" });
  for (const row of log) await runtime.platformLog.record({ platform: "slack", ...row });
  const kv = (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:"));

  const tasks: any[] = [], posts: string[] = [], eyes: string[] = [];
  const fetch = async (url: any, init: any) => {
    calls++;
    const method = String(url).split("/").at(-1)!, body: any = typeof init.body === "string" ? JSON.parse(init.body) : Object.fromEntries(init.body);
    const answer = (v: any) => Response.json(v ?? { ok: false });
    if (method === "auth.test") return answer({ ok: true, team_id: "TEAM", user_id: "UBOT", bot_id: "BSELF" });
    if (method === "apps.connections.open") return answer({ ok: true, url: "ws://fake" });
    if (method === "chat.postMessage") { posts.push(JSON.stringify([body.channel, body.thread_ts ?? null, body.text])); return answer({ ok: true, ts: `900.${posts.length}` }); }
    if (method.startsWith("reactions.")) { eyes.push(`${method} ${body.channel} ${body.timestamp}`); return answer({ ok: true }); }
    return answer(table[key(method, body)]);
  };
  const running = new Map<string, (r: any) => Promise<void>>();
  const base = slackHost(runtime);
  const host: any = { ...base, judgeSlack: async () => ({ respond: true, reason: "judge" }), chats: { ...base.chats, accept: async (m: any, sink: any) => {
    await runtime.checkInbound(m);
    const stop = m.text === "/stop";
    if (!stop || !running.size) tasks.push([m.chatId, m.text, m.userId, !!m.sender, !!m.slackEvent?.correction]);
    // As the runtime does, so the transport can note what the session holds.
    const session = await runtime.ensureChat("slack", m.chatId, { userId: m.userId, chatType: m.chatType });
    const accepted = (delivery: string) => ({ accepted: { sessionId: session.id, delivery, id: "", timestamp: 0 }, done: Promise.resolve() });
    if (stop) { const end = running.get(m.chatId); running.delete(m.chatId); await end?.({ outcome: "cancelled", text: "" }); return accepted("stopped"); }
    if (running.has(m.chatId)) return accepted("queued");
    const over = Promise.withResolvers<void>();
    const end = async (r: any) => { await sink.finished?.(session, r); over.resolve(); };
    if (hold) running.set(m.chatId, end); else setImmediate(() => void end({ outcome: "success", text: "**done**" }));
    return { ...accepted("started"), done: over.promise };
  } } };
  const slack = new SlackTransport(host, { myAccount: "UOWN", botToken: "t", appToken: "t", apiUrl: "http://fake", fetch: fetch as any, live: async () => slackSettings(await runtime.config.get()) });
  await slack.start();
  for (const event of events) {
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "events_api", envelope_id: "e", payload: { team_id: team, event } }) }));
    await settle();
  }
  slack.stop();
  const rows = (await runtime.database.db.selectFrom("platform_events").select(["kind", "channel", "message_id", "thread_id", "target_id", "user_id", "user_name", "text", "detail", "reason"]).orderBy("id").execute()).slice(log.length)
    .map(r => JSON.stringify(Object.values(r))).sort();
  const what = tasks.length ? tasks.some(t => t[3]) ? "owner turn" : "teammate turn" : posts.length ? "refused command" : rows.length ? "ignored, logged" : "ignored"; tally[what] = (tally[what] ?? 0) + 1;
  out.push(JSON.stringify({ kind: "slack_route", kv, sessions, log, table, events, team, hold, want: [JSON.stringify(tasks), ...posts, ...eyes.sort(), ...rows] }));
  await runtime.close();
}
writeFileSync(process.argv[2]!, out.join("\n"));
quietly.log(tally);
process.exit(0);
