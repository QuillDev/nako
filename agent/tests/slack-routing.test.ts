import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../src/runtime.ts";
import { SlackTransport } from "../src/transports/slack.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("Slack did not receive the expected reply");
}

test("Slack replies in place, including threaded DMs, and ignores redelivery after socket reconnect", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async req => ({ text: `answer: ${req.text}`, outcome: "success" }),
  } });
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  const sockets: ServerWebSocket<undefined>[] = [];
  const seen = new Set<string>();
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ok: true, user_id: "UBOT"});
      if (url.pathname === "/apps.connections.open") return Response.json({ok: true, url: `ws://${url.host}/socket`});
      if (url.pathname === "/chat.postMessage") { posts.push(await req.json()); return Response.json({ ok: true, ts: String(posts.length) }); }
      return Response.json({ ok: url.pathname === "/chat.update" });
    }, websocket: {
      open(ws) { sockets.push(ws); ws.send(JSON.stringify({type: "hello"})); },
      message(_ws, raw) { seen.add(JSON.parse(String(raw)).envelope_id); },
    },
  });
  const slack = new SlackTransport(runtime, { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  function send(id: string, channel: string, ts: string, thread?: string, text = `<@UBOT> ${ts}`, parent?: string) {
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: id, payload: { event: {
      type: "message", user: "UHUMAN", channel, channel_type: channel === "D1" ? "im" : "channel", text, ts, thread_ts: thread, parent_user_id: parent,
    } } }));
  }
  try {
    await slack.start(); await until(() => sockets.length === 1);
    send("a", "C1", "1.0"); await until(() => posts.length >= 1);
    sockets[0]!.close(); await until(() => sockets.length === 2);
    send("retry", "C1", "1.0"); send("b", "C1", "2.0", "1.0"); await until(() => posts.length >= 2);
    send("c", "D1", "3.0"); await until(() => posts.length >= 3);
    send("d", "D1", "4.0", "3.0"); await until(() => posts.length >= 4);
    send("other", "C2", "5.0", "1", "unrelated", "UOTHER");
    send("under-reply", "C1", "6.0", "1", "follow-up"); await until(() => posts.length >= 5);
    const original = await runtime.findChat("slack", "C1:1.0", "default");
    expect((await runtime.store.getMessages(original!.id)).filter(r => r.role === "user").map(r => r.content)).toEqual(["1.0", "2.0", "follow-up"]);
    send("older-reply", "C1", "7.0", "old-parent", "old thread", "UBOT"); await until(() => posts.length >= 6);
    expect(seen.has("retry")).toBe(true);
    expect(posts).toEqual([
      {channel: "C1", text: "answer: 1.0"}, {channel: "C1", thread_ts: "1.0", text: "answer: 2.0"},
      {channel: "D1", text: "answer: 3.0"}, {channel: "D1", thread_ts: "3.0", text: "answer: 4.0"},
      {channel: "C1", thread_ts: "1", text: "answer: follow-up"},
      {channel: "C1", thread_ts: "old-parent", text: "answer: old thread"},
    ]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Slack can stay silent without flashing a partial marker, but streams ordinary replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-quiet-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  const writes: Array<{ method: string; text: string }> = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    writes.push({ method: new URL(req.url).pathname, text: (await req.json()).text });
    return Response.json({ ok: true, ts: "2.0" });
  } });
  try {
    const slack = new SlackTransport(runtime, { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
    const session = await runtime.ensureChat("slack", "C1:1.0");
    const quiet = slack.resumeSink("C1:1.0");
    for (const text of [" \nN", " \nNO_RE", " \nNO_REPLY\n"]) await quiet.text?.(text);
    await quiet.finished?.(session, { text: " \nNO_REPLY\n", outcome: "success" });
    const reply = slack.resumeSink("C1:1.0");
    await reply.text?.("NO_REPLY is");
    await until(() => writes.some(w => w.text === "NO_REPLY is"));
    await reply.finished?.(session, { text: "NO_REPLY is a marker", outcome: "success" });
    await until(() => writes.some(w => w.text === "NO_REPLY is a marker"));
    expect(writes).toEqual([
      { method: "/chat.postMessage", text: "NO_REPLY is" },
      { method: "/chat.update", text: "NO_REPLY is a marker" },
    ]);
  } finally { await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
