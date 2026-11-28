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
  function send(id: string, channel: string, ts: string, thread?: string) {
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: id, payload: { event: {
      type: "message", user: "UHUMAN", channel, channel_type: channel === "D1" ? "im" : "channel", text: `<@UBOT> ${ts}`, ts, thread_ts: thread,
    } } }));
  }
  try {
    await slack.start(); await until(() => sockets.length === 1);
    send("a", "C1", "1.0"); await until(() => posts.length >= 1);
    sockets[0]!.close(); await until(() => sockets.length === 2);
    send("retry", "C1", "1.0"); send("b", "C1", "2.0", "1.0"); await until(() => posts.length >= 2);
    send("c", "D1", "3.0"); await until(() => posts.length >= 3);
    send("d", "D1", "4.0", "3.0"); await until(() => posts.length >= 4);
    expect(seen.has("retry")).toBe(true);
    expect(posts).toEqual([
      {channel: "C1", text: "answer: 1.0"}, {channel: "C1", thread_ts: "1.0", text: "answer: 2.0"},
      {channel: "D1", text: "answer: 3.0"}, {channel: "D1", thread_ts: "3.0", text: "answer: 4.0"},
    ]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
