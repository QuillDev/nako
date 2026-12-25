/**
 * Replays made-up owner answers through the TypeScript and Blood request code and compares the refusal the owner reads,
 * the saved request, and the private chat it opens. Delivery to the requester is not part of this replay.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/:
 *   bun compare_access/answers.ts /tmp/answers.jsonl 3000 && blood run --release nako_compare_access.main -- /tmp/answers.jsonl
 *
 * Every person and request is invented.
 */
import "../compare/offline.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "./checkout.ts";
const { openDatabase } = await load("agent/src/db/database.ts");
const { answerRequest } = await load("portal/server/gateway/delegation/requests.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

let seed = Number(process.argv[4] ?? 21);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const TOKEN = "a".repeat(32);
const home = mkdtempSync(join(tmpdir(), "nako-answers-"));
/** The saved origin with its keys sorted. The order it was written in means nothing. */
const sorted = (raw: string) => { try { return JSON.stringify(JSON.parse(raw, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a < b ? -1 : 1)) : v)); } catch { return raw; } };
const out: string[] = [], tally: Record<string, number> = {};
/** Ids and file names are random on both sides. */
const steady = (text: string | null) => text && text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, "UUID").replaceAll(home, "HOME");

for (let n = Number(process.argv[3] ?? 3000); n > 0; n--) {
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  (runtime as any).startRequestChat = () => {};
  const { store } = runtime, db = runtime.database.db;
  const source = pick(["portal", "slack", "slack", "discord"]), dm = chance(.4);
  const user = { portal: "member", slack: "UA", discord: "11" }[source]!, account = source === "portal" ? "ann" : "default";
  const chat = { portal: chance(.96) ? "thread" : "inbox", slack: `${dm ? "D1" : "C1:7.0"}:${pick(["guest", TOKEN])}${chance(.5) ? `:p${TOKEN}` : ""}:${dm ? "dm" : "team"}:UA`, discord: `33:${TOKEN}:${dm ? "dm" : "team"}:11` }[source]!;
  await store.setKv("portal:role:ann", pick(["user", "user", "admin", "former"]));
  if (chance(.5)) await store.setKv("portal:credential-generation:ann", "g1");
  const session = await store.createSession({ source, chatId: chat, chatType: dm ? "dm" : "thread", userId: user, accountId: account });
  const lines = ["hello", "colour filters?\nsecond line", "[uploaded: /inputs/x/a.png]\nsee this", "MEDIA:/tmp/x.png", "a\u0007b\u200bc", "é “q” 😀", "long ".repeat(900)];
  const log = async (kind: string, extra: any, at: number) => { await db.insertInto("platform_events").values({ at, profile: "default", platform: source, kind, channel: chat.split(":")[0]!, backfilled: 0, ...extra } as any).execute(); };
  const thread = source === "portal" || dm && chance(.6) ? null : "7.0";
  let message = 0; const now = Date.now() / 1000;
  const turns = 1 + Math.floor(rnd() * 6);
  for (let i = 0; i < turns; i++) {
    const text = pick(lines);
    const row = await store.appendMessage({ sessionId: session.id, role: "user", content: text, sender: { type: "user", id: user } });
    message = row.id;
    const last = i === turns - 1, at = now - (chance(.1) ? 9000 : 100) + i;
    const id = `${10 + i}.0`, reply = pick(lines);
    if (!last) await store.appendMessage({ sessionId: session.id, role: "assistant", content: reply, finishReason: chance(.1) ? "error" : "stop" });
    if (source === "portal") continue;
    await log("message", { message_id: id, thread_id: chance(.85) ? thread : "99.0", user_id: chance(.93) ? user : "UB", text: `[Slack: from <@UA>]\n${text}`, ...(chance(.05) && { backfilled: 1 }) }, last ? now : at);
    if (!last && chance(.9)) { await log("decision", { message_id: `${50 + i}.0`, target_id: id, thread_id: thread, session_id: session.id, detail: "replied" }, at); await log("sent", { message_id: `${50 + i}.0`, thread_id: thread, user_id: "UBOT", text: reply }, at); }
    if (!last && chance(.1)) await log(pick(["edited", "deleted"]), { message_id: pick([id, `${50 + i}.0`]), user_id: user, text: "x" }, at);
  }
  const origin: any = { source, chat, user, account, generation: source === "portal" ? await store.getKv("portal:credential-generation:ann") : null, message, thread,
    external: source === "portal" ? null : { id: `${9 + turns}.0`, workspace: source === "slack" ? "TEAM" : pick([null, "77"]), bot: "UBOT" },
    ...(chance(.4) && { currentOnly: true }), ...(chance(.4) && { nakoAsk: "Can I check the proof?" }), ...(source === "portal" && { profile: null }) };
  if (source === "discord" && chance(.7)) origin.external.id = "4455";
  if (chance(.05)) origin.message = 9999;
  // The member signed in again after asking, so the old chat is no longer theirs to answer in.
  if (source === "portal" && chance(.15)) await store.setKv("portal:credential-generation:ann", "g2");
  const broken = chance(.03);
  const id = `r${n}`, exact = chance(.25);
  await db.insertInto("owner_requests").values({ id, session_id: session.id, origin: broken ? "{" : JSON.stringify(origin), requester: "Mira Lee", place: "Slack DM", ask: pick(["Pay supplier-1 USD 12.34", "colour filters?\nplease", "hello"]),
    created: now, expires: exact ? now + (chance(.8) ? 5000 : -5) : null } as any).execute();
  if (chance(.1)) await store.setKv(`request-inputs:${id}`, chance(.8) ? JSON.stringify([{ name: "proof 1.txt", data: "aGk=" }]) : pick(["{", JSON.stringify([{ name: "../x", data: "aGk=" }]), JSON.stringify([{ name: "a.txt", data: "!!" }])]));
  if (chance(.05)) await db.updateTable("sessions").set(pick<any>([{ hidden: 1 }, { ended_at: 5, end_reason: "closed" }, { user_id: "other" }])).where("id", "=", session.id).execute();

  const dump = async (table: string) => (await db.selectFrom(table as any).selectAll().execute()) as any[];
  const before = { kv: (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:")), sessions: await dump("sessions"), messages: await dump("messages"), events: await dump("platform_events"), requests: await dump("owner_requests") };
  const decision = pick(["accept", "accept", "decline", "reply", "reply"]);
  const instruction = decision === "reply" ? chance(.6) : chance(.03), private_reply = chance(.05);
  const text = decision === "accept" && chance(.93) ? pick(["", "  "]) : pick(["ok, tell her yes", "  spaced  ", "", " ", "see MEDIA:/tmp/a.png", "y".repeat(1500), "😀".repeat(751), "a\0b", "two\nlines"]);
  const answer = { decision, text, ...(instruction && { instruction: true }), ...(private_reply && { private_reply: true }) };
  const say = async () => { try { return (await answerRequest(runtime, undefined, id, answer)) ? "chat" : "done"; } catch (error) { return (error as Error).message; } };
  const known = ["Send a private", "Accept does", "Private notes", "Only private", "Use up to", "This request has", "The original conversation"];
  const results = [await say(), await say()].map(r => r === "chat" || r === "done" || known.some(k => r.startsWith(k)) ? r : "unreadable");
  // With an unreadable origin, TypeScript saves the decline and then fails to deliver it. Blood reports that at delivery.
  if (broken && decision === "decline" && results[0] === "unreadable") results[0] = "done";
  const chats = [];
  for (const s of (await dump("sessions")).filter(s => !before.sessions.some(b => b.id === s.id))) {
    chats.push([s.source, s.user_id, s.title, steady(await store.getKv(`task_origin:${s.id}`)),
      (await store.getMessages(s.id)).map(m => [m.sender_type, m.sender_id, steady(m.content), m.prompt_images])]);
  }
  const [row] = (await dump("owner_requests"));
  // TypeScript delivers a Portal decline in the same call. Blood saves it and delivers it separately.
  const delivery = row.decision === "decline" ? "queued" : row.delivery;
  const saved = [row.decision, row.response, delivery, row.answered !== null, steady(sorted(row.origin)), await store.getKv(`request-inputs:${id}`)];
  const kind = `${instruction ? "instruction" : decision}: ${results[0]!.slice(0, 24)}`; tally[kind] = (tally[kind] ?? 0) + 1;
  out.push(JSON.stringify({ kind: "answer", home, ...before, id, answer, want: [JSON.stringify(results), JSON.stringify(saved), JSON.stringify(chats)] }));
  await runtime.close();
}
writeFileSync(process.argv[2]!, out.join("\n"));
console.log(tally);
