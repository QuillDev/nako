import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { linkSlack, slackHost, slackUser } from "./slack-host.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("Slack did not answer");
}

test("a linked member outside the allowlist hears once who can let them in; the owner hears who asked", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-access-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(),
    runTurn: async () => ({ text: "chat reply", outcome: "success" }),
  } });
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/users.info") return slackUser(req, { real_name: "Ramez" });
      if (url.pathname === "/chat.postMessage") { const b = await req.json(); posts.push({ channel: b.channel, text: b.text, ...(b.thread_ts ? { thread_ts: b.thread_ts } : {}) }); }
      return Response.json({ ok: true, ts: `${posts.length}.5` });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  const options = { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}`, 
    homeChannel: "CHOME", freeResponseChannels: ["CFREE"] };
  await runtime.access.add("slack-users", ["UOWNER"]);
  await runtime.access.add("slack-admins", ["UOWNER"]);
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  for (const id of ["UOWNER", "UGUEST", "UOTHER"]) await linkSlack(runtime, id);
  let slack = new SlackTransport(slackHost(runtime), options);
  let n = 0;
  const send = (event: Record<string, unknown>) =>
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: String(n++), payload: { event: { type: "message", ts: `${n}.0`, ...event } } }));
  const settle = async (count: number) => { await until(() => posts.length >= count); await Bun.sleep(100); };
  try {
    await slack.start(); await until(() => sockets.length === 1);
    send({ user: "UGUEST", channel: "DGUEST", channel_type: "im", text: "hello" });
    send({ user: "UGUEST", channel: "DGUEST", channel_type: "im", text: "hi" });
    send({ user: "UGUEST", channel: "C1", channel_type: "channel", text: "<@UBOT> are you there?" });
    send({ user: "UOTHER", channel: "CFREE", channel_type: "channel", text: "lunch?" });
    send({ user: "UOTHER", channel: "C1", channel_type: "channel", thread_ts: "40.0", text: "<@UBOT> can you look?" });
    send({ user: "UOWNER", channel: "DOWNER", channel_type: "im", text: "hey" });
    await settle(5);
    expect(posts.toSorted((a, b) => a.channel.localeCompare(b.channel) || a.text.localeCompare(b.text))).toEqual([
      { channel: "C1", text: "hi, you don't have access to me yet. ask <@UOWNER> to add you.", thread_ts: "40.0" },
      { channel: "CHOME", text: "<@UGUEST> (Ramez) messaged me without access. tell nako to add them to let them in." },
      { channel: "CHOME", text: "<@UOTHER> (Ramez) messaged me without access. tell nako to add them to let them in." },
      { channel: "DGUEST", text: "hi, you don't have access to me yet. ask <@UOWNER> to add you." },
      { channel: "DOWNER", text: "chat reply" },
    ]);

    // A restart doesn't tell them again.
    slack.stop();
    slack = new SlackTransport(slackHost(runtime), options);
    await slack.start(); await until(() => sockets.length === 2);
    send({ user: "UGUEST", channel: "DGUEST", channel_type: "im", text: "still nothing?" });
    send({ user: "UOWNER", channel: "DOWNER", channel_type: "im", text: "and you?" });
    await settle(6);
    expect(posts.slice(5)).toEqual([{ channel: "DOWNER", text: "chat reply" }]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
