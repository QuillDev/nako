import { afterEach, expect, test } from "bun:test";
import { openDatabase } from "../src/db/database.ts";
import { channelNameKey, GatewayView } from "../src/db/gateway-view.ts";
import { PlatformLog } from "../src/db/platform-log.ts";
import { SessionStore } from "../src/db/sessions.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

/** A log with a Slack question Nako answered, a Discord message it ignored, and a portal chat. */
async function seeded() {
  const database = await openDatabase(":memory:");
  cleanups.push(() => database.close());
  const store = new SessionStore(database);
  const log = new PlatformLog(store);
  const at = (seconds: number) => store.db.updateTable("platform_events").set({ at: seconds }).where("id", "=", (eb) => eb.selectFrom("platform_events").select(eb.fn.max("id").as("m"))).execute();
  const add = async (seconds: number, event: Parameters<PlatformLog["record"]>[0]) => { await log.record(event); await at(seconds); };
  const slack = { profile: "default", platform: "slack", channel: "C1" } as const;
  await store.setKv(channelNameKey("default", "slack", "C1"), "#deploys");
  await add(100, { ...slack, kind: "message", messageId: "1.0", userId: "USAM", userName: "Sam", text: "is the deploy green?" });
  await add(101, { ...slack, kind: "decision", targetId: "1.0", detail: "judge respond", reason: "a direct question" });
  await add(102, { ...slack, kind: "sent", messageId: "2.0", text: "yes, all green", sessionId: "S-slack" });
  await add(102, { ...slack, kind: "decision", targetId: "1.0", messageId: "2.0", detail: "replied" });
  await add(103, { ...slack, kind: "edited", messageId: "1.0", userId: "USAM", text: "is the deploy green? (nvm)" });
  await add(104, { ...slack, kind: "reaction_added", targetId: "2.0", userId: "USAM", detail: "turtle" });
  await add(105, { ...slack, kind: "reaction_added", targetId: "2.0", userId: "UALEX", userName: "Alex", detail: "+1" });
  await add(106, { ...slack, kind: "reaction_removed", targetId: "2.0", userId: "UALEX", detail: "+1" });
  await add(110, { profile: "default", platform: "discord", channel: "D1", kind: "message", messageId: "9", userId: "URILEY", userName: "Riley", text: "anyone want tacos" });
  await add(111, { profile: "default", platform: "discord", channel: "D1", kind: "decision", targetId: "9", detail: "ignored", reason: "not addressed" });
  await add(112, { profile: "work", platform: "slack", channel: "C9", kind: "message", messageId: "5.0", userId: "UX", text: "another profile" });
  const chat = await store.createSession({ source: "portal", title: "Month-end close", profileName: "default" });
  await store.appendMessage({ sessionId: chat.id, role: "user", content: "rerun the accrual check", timestamp: 120 });
  await store.appendMessage({ sessionId: chat.id, role: "assistant", content: "", toolCalls: "[{}]", timestamp: 121 });
  await store.appendMessage({ sessionId: chat.id, role: "tool", content: "ok", timestamp: 121 });
  const reply = await store.appendMessage({ sessionId: chat.id, role: "assistant", content: "accruals match", timestamp: 122 });
  await store.db.insertInto("reply_votes").values({ platform: "portal", channel: chat.id, message_id: String(reply.id), voter: "owner", voter_name: "You",
    profile: "default", vote: -1, text: "accruals match", session_id: chat.id, row_id: reply.id, voted_at: 130 }).execute();
  return { view: new GatewayView(store), chat: chat.id, reply: reply.id };
}

test("the stream holds every message said on Slack, Discord and in portal chats, newest first, with what came of each", async () => {
  const { view } = await seeded();
  const { rows } = await view.stream("default");
  expect(rows.map((r) => [r.platform, r.user_name, r.text, r.outcome, r.reactions, r.edited])).toEqual([
    ["portal", "Nako", "accruals match", null, ["-1"], false],
    ["portal", "You", "rerun the accrual check", null, [], false],
    ["discord", "Riley", "anyone want tacos", "Ignored", [], false],
    ["slack", "Nako", "yes, all green", null, ["turtle"], false],
    ["slack", "Sam", "is the deploy green? (nvm)", "Replied", [], true],
  ]);
  expect(rows.find((r) => r.platform === "slack")?.channel_name).toBe("#deploys");
});

test("the stream narrows by platform, channel, person, kind and text, and pages back by time", async () => {
  const { view, chat } = await seeded();
  const texts = async (f: Parameters<GatewayView["stream"]>[1]) => (await view.stream("default", f)).rows.map((r) => r.text);
  expect(await texts({ platform: "discord" })).toEqual(["anyone want tacos"]);
  expect(await texts({ channel: "C1" })).toEqual(["yes, all green", "is the deploy green? (nvm)"]);
  expect(await texts({ channel: chat })).toEqual(["accruals match", "rerun the accrual check"]);
  expect(await texts({ user: "USAM" })).toEqual(["is the deploy green? (nvm)"]);
  expect(await texts({ user: "nako" })).toEqual(["accruals match", "yes, all green"]);
  expect(await texts({ user: "you" })).toEqual(["rerun the accrual check"]);
  expect(await texts({ kind: "ignored" })).toEqual(["anyone want tacos"]);
  expect(await texts({ kind: "replied" })).toEqual(["is the deploy green? (nvm)"]);
  expect(await texts({ text: "TACOS" })).toEqual(["anyone want tacos"]);
  const first = await view.stream("default", { limit: 2 });
  expect(first.rows.map((r) => r.text)).toEqual(["accruals match", "rerun the accrual check"]);
  expect((await view.stream("default", { limit: 2, before: first.before })).rows.map((r) => r.text)).toEqual(["anyone want tacos", "yes, all green"]);
  const slackFirst = await view.stream("default", { platform: "slack", limit: 1 });
  expect(slackFirst.rows.map((r) => r.text)).toEqual(["yes, all green"]);
  expect((await view.stream("default", { platform: "slack", limit: 1, before: slackFirst.before })).rows.map((r) => r.text)).toEqual(["is the deploy green? (nvm)"]);
});

test("one message comes back with the judge's call, Nako's reply, edits and reactions, removed ones marked", async () => {
  const { view } = await seeded();
  const asked = await view.message("default", "slack", "C1", "1.0");
  expect(asked).toMatchObject({ user_name: "Sam", channel_name: "#deploys", session: "S-slack" });
  expect(asked!.events.map((e) => [e.kind, "detail" in e ? e.detail : null, "text" in e ? e.text : null])).toEqual([
    ["decision", "judge respond", null], ["replied", null, "yes, all green"], ["edited", null, "is the deploy green? (nvm)"],
  ]);
  const answer = await view.message("default", "slack", "C1", "2.0");
  expect(answer).toMatchObject({ nako: true, in_reply_to: { user_name: "Sam", text: "is the deploy green?" } });
  expect(answer!.reactions).toEqual([{ emoji: "turtle", user: "Sam", removed: false }, { emoji: "+1", user: "Alex", removed: true }]);
  expect(await view.message("default", "slack", "C1", "404.0")).toBeNull();
});

test("the votes list shows reactions still standing on Nako's posts, any emoji, with portal thumbs", async () => {
  const { view, chat } = await seeded();
  const { rows } = await view.reactions("default");
  expect(rows.map((r) => [r.platform, r.emoji, r.user_name, r.text])).toEqual([
    ["portal", "-1", "You", "accruals match"], ["slack", "turtle", "Sam", "yes, all green"],
  ]);
  expect(rows[0]).toMatchObject({ session: chat, portal: true });
  expect((await view.reactions("default", { emoji: "turtle" })).rows.map((r) => r.platform)).toEqual(["slack"]);
  expect((await view.reactions("default", { platform: "slack" })).rows.map((r) => r.emoji)).toEqual(["turtle"]);
  expect(await view.emojis("default")).toEqual(["turtle", "+1", "-1"]);
});

test("the pickers list channels and people, naming channels the log has no name for through the platform", async () => {
  const { view } = await seeded();
  const asked: string[] = [];
  view.nameChannels("discord", async (channel) => { asked.push(channel); return "#lunch"; });
  const first = await view.filters("default");
  expect(first.channels.toSorted((a, b) => a.channel.localeCompare(b.channel))).toEqual([
    { platform: "slack", channel: "C1", name: "#deploys" }, { platform: "discord", channel: "D1", name: "#lunch" },
  ].toSorted((a, b) => a.channel.localeCompare(b.channel)));
  expect(first.people.map((p) => p.name).toSorted()).toEqual(["Riley", "Sam"]);
  await view.filters("default");
  expect(asked).toEqual(["D1"]);
  expect((await view.stream("default", { platform: "discord" })).rows[0]?.channel_name).toBe("#lunch");
});
