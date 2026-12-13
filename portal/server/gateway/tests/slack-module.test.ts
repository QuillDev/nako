import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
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
        if (id === "U123" || id === "U456") return Response.json({ ok: true, user: { id, name: "sky" } });
      }
      if (url.pathname === "/conversations.open" && (await req.json()).users === "U123") return Response.json({ ok: true, channel: { id: "D9" } });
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
  const say = (channel: string, ts: string, text: string, thread?: string, user = "U123") => {
    expect(sockets).toHaveLength(1);
    sockets[0]!.send(JSON.stringify({ type: "events_api", envelope_id: `e${++n}`, payload: { event: {
      type: "message", user, channel, channel_type: channel.startsWith("D") ? "im" : "channel", text, ts, thread_ts: thread,
    } } }));
  };
  return { sockets, opened: () => opened, posts, say, connection: { apiUrl: `http://127.0.0.1:${server.port}` } };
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

test("Slack connects only while the profile has it on, --no-slack keeps it off, and turning it back on opens one connection", async () => {
  const { runtime, slack, host } = await setup();
  const live = host();
  live.start();
  await Bun.sleep(100);
  expect(slack.opened()).toBe(0);

  await live.set("default", "slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "1.0", "hi");
  await until(() => slack.posts.length === 1);

  await runtime.store.createSession({ source: "slack", chatId: "D2", profileName: "other", userId: "U2", chatType: "dm" });
  await runtime.store.createSession({ source: "slack", chatId: "C1", userId: "U3", chatType: "channel" });
  const targets = async () => (await live.view("default")).find((m) => m.name === "drive_sync")!.fields.find((f) => f.key === "alert_target")!.destinations;
  expect((await targets())?.map((d) => d.target)).toEqual(["slack:D1"]);
  await live.set("default", "slack", { enabled: false });
  expect(await targets()).toEqual([]);
  await until(() => slack.sockets.length === 0);
  expect(live.platforms()).toEqual([]);
  expect(() => live.deliver("slack", "default", { chatId: "C1" }, "nowhere")).toThrow("slack isn't connected");

  await live.set("default", "slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "2.0", "again");
  await until(() => slack.posts.length === 2);
  await Bun.sleep(100);
  expect(slack.posts).toEqual([{ channel: "D1", text: "reply 1" }, { channel: "D1", text: "reply 2" }]);
  live.stop();
  await until(() => slack.sockets.length === 0);

  await runtime.config.set("default", { modules: { slack: { enabled: true } } });
  const flagged = host(["slack"]);
  flagged.start();
  await Bun.sleep(100);
  expect(slack.sockets).toHaveLength(0);
});

test("after a handover each message is answered once by the new Nako, the old one still posts without reconnecting, and old thread links still route", async () => {
  const { runtime, slack, host } = await setup();
  await runtime.config.set("default", { modules: { slack: { enabled: true } } });
  // A thread the bot replied in before Slack was a module, linked to the chat it continues.
  await runtime.store.setKv("slack-reply:default:C1:9.0", "C1:8.0");
  const old = host();
  old.start();
  await until(() => slack.sockets.length === 1);
  slack.say("C1", "10.0", "follow-up", "9.0");
  await until(() => slack.posts.length === 1);
  expect(slack.posts[0]).toEqual({ channel: "C1", text: "reply 1", thread_ts: "9.0" });
  expect(await runtime.findChat("slack", "C1:8.0", "default")).not.toBeNull();

  const handed = old.suspend();
  await until(() => slack.sockets.length === 0);
  const next = host();
  next.start(handed);
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "11.0", "after");
  await until(() => slack.posts.length === 2);

  // send_message from a turn the old Nako is finishing, and a cron post from the new one.
  expect(await old.deliver("slack", "default", { chatId: "C1", threadId: "9.0" }, "from the old one")).toEqual(["3.0"]);
  expect(await next.deliver("slack", "default", { chatId: "C2" }, "from cron")).toEqual(["4.0"]);
  await Bun.sleep(100);
  expect(slack.posts.slice(1)).toEqual([
    { channel: "D1", text: "reply 2" },
    { channel: "C1", text: "from the old one", thread_ts: "9.0" },
    { channel: "C2", text: "from cron" },
  ]);
  expect(slack.sockets).toHaveLength(1);
  expect(slack.opened()).toBe(2);
});

test("my Slack account comes from this profile, and a failed lookup leaves DM me pointed at the saved user", async () => {
  const { runtime, slack, host } = await setup();
  const live = host();
  live.start();
  await runtime.store.createSession({ source: "slack", chatId: "D1", userId: "U123", displayName: "Alex" });
  await runtime.store.createSession({ source: "slack", chatId: "D2", userId: "U456", profileName: "other", displayName: "Alex" });
  const accounts = (await live.view("default")).find((m) => m.name === "slack")!.fields[0]!.accounts!;
  expect(accounts.map((a) => a.id)).toEqual(["U123"]);
  await live.set("default", "slack", { enabled: true, settings: { my_account: accounts[0]!.id } });
  await expect(live.set("default", "slack", { settings: { my_account: "U999" } })).rejects.toThrow();
  await live.deliver("slack", "default", { chatId: "me" }, "private");
  expect(slack.posts).toEqual([{ channel: "D9", text: "private" }]);
});

test("Slack identifies the linked account, not an admin with the same display name", async () => {
  const { runtime, slack, host, prompts } = await setup();
  await runtime.access.add("default", "slack-admins", ["U456"]);
  const live = host();
  live.start();
  await live.set("default", "slack", { enabled: true, settings: { my_account: "U123" } });
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "1.0", "hello");
  await until(() => slack.posts.length === 1);
  slack.say("D2", "2.0", "hello", undefined, "U456");
  await until(() => slack.posts.length === 2);
  expect(prompts[0]).toContain("<@U123>, the profile owner (sky)");
  expect(prompts[1]).toContain("<@U456> (sky)");
});
