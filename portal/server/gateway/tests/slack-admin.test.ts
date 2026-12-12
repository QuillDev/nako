import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { slackHost } from "./slack-host.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("Slack did not answer");
}

test("only the owner's Slack commands run; anyone else's are refused before the agent sees them", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-admin-"));
  const ran: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(),
    runTurn: async req => {
      const cmd = req.text.trim();
      if (cmd.startsWith("/")) { ran.push(cmd); return { text: `ran ${cmd}`, outcome: "success" }; }
      return { text: "chat reply", outcome: "success" };
    },
  } });
  const posts: Array<{ channel: string; text: string }> = [];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/chat.postMessage") { const b = await req.json(); posts.push({ channel: b.channel, text: b.text }); }
      return Response.json({ ok: true, ts: `${posts.length}.5` });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  await runtime.access.add("default", "slack-admins", ["UOWNER"]);
  let n = 0;
  const send = async (event: Record<string, unknown>) => {
    const before = posts.length;
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: String(n++), payload: { event: { type: "message", ts: `${n}.0`, ...event } } }));
    await until(() => posts.length > before);
  };
  try {
    await slack.start(); await until(() => sockets.length === 1);
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "/model openai/gpt-5" });
    await send({ user: "UCOWORKER", channel: "C1", channel_type: "channel", text: "<@UBOT> /status" });
    await send({ bot_id: "BOTHER", username: "other bot", subtype: "bot_message", channel: "C1", channel_type: "channel", text: "<@UBOT> /compact" });
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "!model" });
    await send({ bot_id: "BOTHER", username: "other bot", subtype: "bot_message", channel: "C1", channel_type: "channel", text: "<@UBOT> !model reset" });
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "/etc/hosts looks off" });
    await send({ user: "UOWNER", channel: "D1", channel_type: "im", text: "/status" });
    await send({ user: "UOWNER", channel: "C1", channel_type: "channel", text: "<@UBOT> /model openai/gpt-5" });
    await send({ user: "UOWNER", channel: "C1", channel_type: "channel", text: "<@UBOT> !model reset" });
    expect(ran).toEqual(["/status", "/model openai/gpt-5", "/model reset"]);
    expect(posts).toEqual([
      { channel: "D2", text: "only the owner can run commands here." },
      { channel: "C1", text: "only the owner can run commands here." },
      { channel: "C1", text: "only the owner can run commands here." },
      { channel: "D2", text: "only the owner can run commands here." },
      { channel: "C1", text: "only the owner can run commands here." },
      { channel: "D2", text: "chat reply" },
      { channel: "D1", text: "ran /status" },
      { channel: "C1", text: "ran /model openai/gpt-5" },
      { channel: "C1", text: "ran /model reset" },
    ]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
