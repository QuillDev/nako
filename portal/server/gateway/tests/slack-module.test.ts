import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { linkSlack } from "./slack-host.ts";
import { driveSync } from "../modules/drive_sync/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { createSlack } from "../modules/slack/index.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("timed out");
}

/** A stand-in Slack: Socket Mode connections it can push events down, and a Web API that keeps what the bot posts. */
function fakeSlack() {
  const sockets: ServerWebSocket<undefined>[] = [];
  let opened = 0;
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/users.info") {
        const id = (await req.formData()).get("user");
        if (id === "UAPP") return Response.json({ ok: true, user: { id, deleted: false, is_bot: true } });
        if (id === "UUNKNOWN") return Response.json({ ok: true, user: { id, deleted: false } });
        if (id === "U123" || id === "U456") return Response.json({ ok: true, user: { id, name: "sky", is_bot: false, deleted: false } });
      }
      if (url.pathname === "/conversations.open") {
        const { users } = await req.json();
        return Response.json({ ok: true, channel: { id: users === "U123" ? "D9" : `D${users}` } });
      }
      if (url.pathname === "/conversations.history" || url.pathname === "/conversations.replies") {
        return Response.json({ ok: true, messages: [
          ...posts.map(({ text }, i) => ({ ts: `${i + 1}.0`, text, user: "UBOT" })),
          { ts: "50.0", text: "!link", user: "U123" },
          { ts: "51.0", text: "private", user: "U456" },
        ] });
      }
      if (url.pathname === "/socket" && srv.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/chat.postMessage") {
        const body = await req.json() as { channel: string; text: string; thread_ts?: string };
        posts.push({ channel: body.channel, text: body.text, ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}) });
        return Response.json({ ok: true, ts: `${posts.length}.0` });
      }
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) { opened += 1; sockets.push(ws); ws.send(JSON.stringify({ type: "hello" })); },
      message() {},
      close(ws) { sockets.splice(sockets.indexOf(ws), 1); },
    },
  });
  cleanups.push(() => void server.stop(true));
  let n = 0;
  const event = (body: Record<string, unknown>) => {
    expect(sockets).toHaveLength(1);
    sockets[0]!.send(JSON.stringify({ type: "events_api", envelope_id: `e${++n}`, payload: { event: body } }));
  };
  const say = (channel: string, ts: string, text: string, thread?: string, user = "U123") => {
    event({ type: "message", user, channel, channel_type: channel.startsWith("D") ? "im" : "channel", text, ts, thread_ts: thread });
  };
  return { sockets, event, opened: () => opened, posts, say, connection: { apiUrl: `http://127.0.0.1:${server.port}` } };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-module-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const prompts: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async (req) => ({ text: `reply ${prompts.push(req.text)}`, outcome: "success" }),
  } });
  cleanups.push(() => runtime.close());
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  process.env.SLACK_APP_TOKEN = "xapp-test";
  cleanups.push(() => { delete process.env.SLACK_BOT_TOKEN; delete process.env.SLACK_APP_TOKEN; });
  const slack = fakeSlack();
  const host = (off: string[] = []) => {
    const made = new ModuleHost({ runtime, modules: [createSlack(slack.connection), driveSync], off, portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
    cleanups.push(() => made.stop());
    return made;
  };
  return { runtime, slack, host, prompts };
}

test("Slack connects only while enabled, --no-slack keeps it off, and turning it back on opens one connection", async () => {
  const { runtime, slack, host } = await setup();
  const live = host();
  live.start();
  await Bun.sleep(100);
  expect(slack.opened()).toBe(0);

  await live.set("slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  await linkSlack(runtime, "U123");
  slack.say("D1", "1.0", "hi");
  await until(() => slack.posts.length === 1);

  await runtime.store.createSession({ source: "slack", chatId: "D2", accountId: "other", userId: "U2", chatType: "dm" });
  await runtime.store.createSession({ source: "slack", chatId: "C1", userId: "U3", chatType: "channel" });
  const targets = async () => (await live.view()).find((m) => m.name === "drive_sync")!.fields.find((f) => f.key === "alert_target")!.destinations;
  expect((await targets())?.map((d) => d.target)).toEqual(["slack:D1"]);
  await live.set("slack", { enabled: false });
  expect(await targets()).toEqual([]);
  await until(() => slack.sockets.length === 0);
  expect(live.platforms()).toEqual([]);
  expect(() => live.deliver("slack", { chatId: "C1" }, "nowhere")).toThrow("slack isn't connected");

  await live.set("slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "2.0", "again");
  await until(() => slack.posts.length === 2);
  await Bun.sleep(100);
  expect(slack.posts).toEqual([{ channel: "D1", text: "reply 1" }, { channel: "D1", text: "reply 2" }]);
  live.stop();
  await until(() => slack.sockets.length === 0);

  await runtime.config.set({ modules: { slack: { enabled: true } } });
  const flagged = host(["slack"]);
  flagged.start();
  await Bun.sleep(100);
  expect(slack.sockets).toHaveLength(0);
});

test("after a handover each message is answered once by the new Nako, the old one still posts without reconnecting, and old thread links still route", async () => {
  const { runtime, slack, host } = await setup();
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  const token = await linkSlack(runtime, "U123");
  // A thread the bot replied in before Slack was a module, linked to the chat it continues.
  await runtime.store.setKv("slack-reply:default:C1:9.0", "C1:8.0");
  const old = host();
  old.start();
  await until(() => slack.sockets.length === 1);
  slack.say("C1", "10.0", "HELLO-WORLD", "9.0");
  await until(() => slack.posts.length === 1);
  expect(slack.posts[0]).toEqual({ channel: "C1", text: "reply 1", thread_ts: "9.0" });
  expect((await runtime.findChat("slack", `C1:8.0:${token}:team:U123`))?.user_id).toBe("U123");

  const handed = old.suspend();
  await until(() => slack.sockets.length === 0);
  const next = host();
  next.start(handed);
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "11.0", "after");
  await until(() => slack.posts.length === 2);

  // send_message from a turn the old Nako is finishing, and a cron post from the new one.
  expect(await old.deliver("slack", { chatId: "C1", threadId: "9.0" }, "from the old one")).toEqual(["3.0"]);
  expect(await next.deliver("slack", { chatId: "C2" }, "from cron")).toEqual(["4.0"]);
  await Bun.sleep(100);
  expect(slack.posts.slice(1)).toEqual([
    { channel: "D1", text: "reply 2" },
    { channel: "C1", text: "from the old one", thread_ts: "9.0" },
    { channel: "C2", text: "from cron" },
  ]);
  expect(slack.sockets).toHaveLength(1);
  expect(slack.opened()).toBe(2);
});

test("my Slack account comes from owner chats, and a failed lookup leaves DM me pointed at the saved user", async () => {
  const { runtime, slack, host } = await setup();
  const live = host();
  live.start();
  await runtime.store.createSession({ source: "slack", chatId: "D1", userId: "U123", displayName: "Alex" });
  await runtime.store.createSession({ source: "slack", chatId: "D2", userId: "U456", accountId: "other", displayName: "Alex" });
  const accounts = (await live.view()).find((m) => m.name === "slack")!.fields[0]!.accounts!;
  expect(accounts.map((a) => a.id)).toEqual(["U123"]);
  await live.set("slack", { enabled: true, settings: { my_account: accounts[0]!.id } });
  await expect(live.set("slack", { settings: { my_account: "U999" } })).rejects.toThrow();
  const token = await linkSlack(runtime, "U456");
  await runtime.ensureChat("slack", `D2:${token}:dm:U456`, { userId: "U456", chatType: "dm" });
  const choices = (await live.view()).find(m => m.name === "slack")!.fields[0]!.accounts!;
  expect(choices.map(a => a.id)).not.toContain("U456");
  await expect(live.set("slack", { settings: { my_account: "U456" } })).rejects.toThrow();
  await live.deliver("slack", { chatId: "me" }, "private");
  expect(slack.posts).toEqual([{ channel: "D9", text: "private" }]);
});

test("Slack identifies the linked account, not an admin with the same display name", async () => {
  const { runtime, slack, host, prompts } = await setup();
  await runtime.access.add("slack-admins", ["U123", "U456"]);
  const live = host();
  live.start();
  await live.set("slack", { enabled: true, settings: { my_account: "U123" } });
  await until(() => slack.sockets.length === 1);
  await linkSlack(runtime, "U456");
  slack.say("D1", "1.0", "hello");
  await until(() => slack.posts.length === 1);
  slack.say("D2", "2.0", "hello", undefined, "U456");
  await until(() => slack.posts.length === 2);
  expect(prompts[0]).toContain("<@U123>, the owner (sky)");
  expect(prompts[1]).toContain("<@U456> (sky)");
});

test("only a verified human's own DM gets a claimable !link code, kept out of chat, votes, history and the log", async () => {
  const { runtime, slack, host, prompts } = await setup();
  const live = host();
  live.start();
  await live.set("slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  await runtime.access.add("slack-users", ["U456"]);
  const dm = { type: "message", user: "U123", channel: "D9", channel_type: "im", text: "!link" };
  const refused = [
    { channel: "C1", channel_type: "channel" }, { channel: "D9", channel_type: "mpim" }, { channel: "D2" },
    { text: "!link extra" }, { bot_id: "B1" }, { app_id: "A1" }, { user: "UAPP", channel: "DUAPP" },
    { user: "UUNKNOWN", channel: "DUUNKNOWN" }, { edited: { user: "U123" } }, { files: [{ name: "test.txt" }] },
  ];
  for (const [i, body] of refused.entries()) slack.event({ ...dm, ts: `10.${i}`, ...body });
  slack.say("D9", "11.0", "private before linking");
  await Bun.sleep(100);
  expect(slack.posts.length).toBe(0);

  slack.say("D9", "12.0", "  !link  ");
  await until(() => slack.posts.length === 1);
  const post = slack.posts[0]!;
  expect(post.channel).toBe("D9");
  const code = post.text.match(/\b[A-Z0-9]{5}-[A-Z0-9]{5}\b/)?.[0];
  await runtime.store.setKv("portal:role:staff", "user");
  expect(await new ChatBindings(runtime.store).claim("staff", code ?? "")).toBe(true);
  await runtime.access.add("slack-users", ["U123"]);
  slack.say("D9", "1.0", post.text, undefined, "UBOT");
  slack.event({ ...dm, ts: "13.0", text: "forwarded", attachments: [{ text: post.text }] });
  slack.event({ ...dm, ts: "14.0", subtype: "message_changed", message: { user: "U123", ts: "12.0", text: post.text } });
  for (const user of ["U123", "U456"]) {
    slack.event({ type: "reaction_added", user, reaction: "+1", item_user: "UBOT", item: { type: "message", channel: "D9", ts: "1.0" } });
  }
  slack.say("D9", "14.1", `pasted:\n${code}`);
  slack.say("C1", "15.0", "<@UBOT> !link");
  slack.say("D9", "16.0", "can you check HELLO-WORLD and ASSET-TRACK");
  await until(() => slack.posts.length >= 2);
  slack.event({ type: "reaction_added", user: "U456", reaction: "+1", item_user: "UBOT", item: { type: "message", channel: "D9", ts: "2.0" } });
  await Bun.sleep(50);
  expect(prompts.map(p => p.endsWith("can you check HELLO-WORLD and ASSET-TRACK"))).toEqual([true]);
  expect(slack.posts.length).toBe(2);
  expect(await runtime.store.db.selectFrom("reply_votes").select("voter").execute()).toEqual([]);
  const rows = await runtime.store.db.selectFrom("platform_events").selectAll().execute();
  expect(JSON.stringify(rows).includes(code!)).toBe(false);
  expect(/!link|private before linking|U456|forwarded/.test(JSON.stringify(rows))).toBe(false);
  const history = await live.history("slack", "D9", undefined, 50);
  expect(history?.length).toBe(1);
  expect((history?.[0] as { text: string } | undefined)?.text === "reply 1").toBe(true);
});
