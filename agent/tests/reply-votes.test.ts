import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../src/runtime.ts";
import { DiscordTransport } from "../src/transports/discord.ts";
import { SlackTransport } from "../src/transports/slack.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("timed out");
}

async function runtimeAnswering(text: string) {
  const root = mkdtempSync(join(tmpdir(), "nako-votes-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async () => ({ text, outcome: "success" }),
  } });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => runtime.close());
  return runtime;
}

const summary = async (runtime: NakoRuntime) => {
  const { karma, votes } = await runtime.votes.list("default");
  return { karma, votes: votes.map((v) => ({ platform: v.platform, vote: v.vote, voter: v.voter, text: v.text, linked: v.session !== null })) };
};

test("thumbs on the bot's Slack replies count as votes, old replies included, and taking one off takes it back", async () => {
  const runtime = await runtimeAnswering("**14 refunds** went out last week");
  const sockets: ServerWebSocket<undefined>[] = [];
  let posted = 0;
  // Slack shows an old bot message from before links were kept and a message from someone else; new
  // replies are found by the link kept when they were sent, not by reading them back.
  const history: Record<string, string> = { "50.0": "the replay finished with 0 mismatches", "60.0": "a human said this" };
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/chat.postMessage") {
        return Response.json({ ok: true, ts: `${100 + ++posted}.0` });
      }
      if (url.pathname === "/conversations.replies") {
        const ts = new URLSearchParams(await req.text()).get("ts")!;
        return Response.json({ ok: true, messages: history[ts] ? [{ ts, text: history[ts] }] : [] });
      }
      if (url.pathname === "/users.info") return Response.json({ ok: true, user: { real_name: "Alex" } });
      return Response.json({ ok: true });
    }, websocket: { open(ws) { sockets.push(ws); ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  cleanups.push(() => void server.stop(true));
  const slack = new SlackTransport(runtime, { botToken: "t", appToken: "t", apiUrl: `http://127.0.0.1:${server.port}` });
  await slack.start();
  cleanups.push(() => slack.stop());
  await until(() => sockets.length === 1);
  let envelope = 0;
  const event = (e: Record<string, unknown>) => sockets[0]!.send(JSON.stringify({ type: "events_api", envelope_id: String(++envelope), payload: { event: e } }));
  const react = (type: string, user: string, reaction: string, ts: string, itemUser = "UBOT") =>
    event({ type, user, reaction, item_user: itemUser, item: { type: "message", channel: "C1", ts } });

  // An old reply's chat, saved before this feature, so only its text can find it.
  const old = await runtime.ensureChat("slack", "C1:40.0");
  await runtime.store.appendMessage({ sessionId: old.id, role: "assistant", content: "The replay finished with **0** mismatches" });

  event({ type: "message", user: "UHUMAN", channel: "C1", channel_type: "channel", text: "<@UBOT> refunds?", ts: "1.0" });
  await until(() => posted === 1);
  await Bun.sleep(50);

  react("reaction_added", "UALEX", "+1::skin-tone-3", "101.0");
  react("reaction_added", "USAM", "-1", "50.0");
  react("reaction_added", "USAM", "+1", "60.0", "UHUMAN");
  react("reaction_added", "URILEY", "tada", "101.0");
  await until(async () => (await runtime.votes.list("default")).votes.length === 2);
  expect(await summary(runtime)).toEqual({ karma: 0, votes: [
    { platform: "slack", vote: -1, voter: "USAM", text: "The replay finished with **0** mismatches", linked: true },
    { platform: "slack", vote: 1, voter: "UALEX", text: "**14 refunds** went out last week", linked: true },
  ] });

  react("reaction_removed", "USAM", "-1", "50.0");
  await until(async () => (await runtime.votes.list("default")).votes.length === 1);
  expect((await summary(runtime)).karma).toBe(1);
});

const reaction = (user: string, emoji: string, author?: string) =>
  ({ user_id: user, channel_id: "DM1", message_id: "m1", emoji: { name: emoji }, ...(author ? { message_author_id: author } : {}), member: { user: { username: user.toLowerCase() } } });

test("thumbs on the bot's Discord replies count as votes, and taking one off takes it back", async () => {
  const runtime = await runtimeAnswering("done, the cron runs at 6 AM");
  const sent: Record<string, string> = {};
  const { promise: connected, resolve: onOpen } = Promise.withResolvers<ServerWebSocket<undefined>>();
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/gateway" && srv.upgrade(req)) return;
      const message = url.pathname.match(/channels\/[^/]+\/messages\/([^/]+)$/)?.[1];
      if (message && req.method === "GET") return Response.json({ id: message, content: sent[message] ?? "" });
      if (/channels\/[^/]+\/messages$/.test(url.pathname) && req.method === "POST") {
        const id = `m${Object.keys(sent).length + 1}`;
        sent[id] = (await req.json() as { content: string }).content;
        return Response.json({ id });
      }
      return Response.json({ id: "x" });
    },
    websocket: {
      open(ws) { onOpen(ws); ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } })); },
      message(ws, raw) {
        if ((JSON.parse(String(raw)) as { op: number }).op === 2) ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s", resume_gateway_url: "ws://x", user: { id: "BOT" } } }));
      },
    },
  });
  cleanups.push(() => void server.stop(true));
  const discord = new DiscordTransport(runtime, { token: "t", gatewayUrl: `ws://127.0.0.1:${server.port}/gateway`, apiUrl: `http://127.0.0.1:${server.port}` });
  discord.start();
  cleanups.push(() => discord.stop());
  const socket = await connected;
  await Bun.sleep(50);
  const dispatch = (t: string, d: unknown) => socket.send(JSON.stringify({ op: 0, s: 2, t, d }));

  dispatch("MESSAGE_CREATE", { id: "u1", channel_id: "DM1", content: "move the cron", author: { id: "OWNER", username: "quill" } });
  await until(() => Object.keys(sent).length === 1);
  await Bun.sleep(50);

  dispatch("MESSAGE_REACTION_ADD", reaction("SAM", "👍", "BOT"));
  dispatch("MESSAGE_REACTION_ADD", reaction("RILEY", "👎🏽", "BOT"));
  dispatch("MESSAGE_REACTION_ADD", reaction("BOT", "👍", "BOT"));
  await until(async () => (await runtime.votes.list("default")).votes.length === 2);
  expect((await summary(runtime)).votes.map((v) => [v.voter, v.vote, v.text, v.linked]).toSorted()).toEqual([
    ["RILEY", -1, "done, the cron runs at 6 AM", true],
    ["SAM", 1, "done, the cron runs at 6 AM", true],
  ]);

  dispatch("MESSAGE_REACTION_REMOVE", reaction("RILEY", "👎🏽"));
  await until(async () => (await runtime.votes.list("default")).votes.length === 1);
  expect((await summary(runtime)).karma).toBe(1);
});
