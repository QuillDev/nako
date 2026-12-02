import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../src/agent/facade.ts";
import { loadProfileConfig, slackSettings } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import type { FetchLike } from "../src/providers/http.ts";
import { NakoRuntime } from "../src/runtime.ts";
import { SlackTransport } from "../src/transports/slack.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("timed out waiting");
}

type ModelCall = { instructions: string; said: string; history: string; model: string; effort?: string; tier?: string };
type SlackEvent = { user?: string; bot_id?: string; subtype?: string; channel: string; text: string; thread_ts?: string; parent_user_id?: string };

/** The real transport and agent wired as nako-bun does, against a fake Slack and a fake model that says NO_REPLY to lunch talk. */
async function slackWorld(extra: string, slackExtra = "") {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-channels-"));
  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-test\n");
  writeFileSync(join(root, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: { access_token: "x.e30.y", refresh_token: "r" } } } }));
  writeFileSync(join(root, "config.yaml"), [
    "model: { provider: openai, default: gpt-5.4 }",
    "slack:",
    "  free_response_channels: CWORK",
    "  channel_prompts: { CFREE: FREE-CHANNEL-RULES, CWORK: WORK-CHANNEL-RULES }",
    slackExtra,
    "platform_hints: { slack: { append: GLOBAL-SLACK-RULES } }",
    "platforms:",
    "  slack:",
    "    extra:",
    "      free_response_channels: CFREE",
    "      reply_in_thread: false",
    extra,
  ].join("\n"));
  const calls: ModelCall[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const last = JSON.stringify(body.input.at(-1));
    const said = JSON.parse(last).content?.[0]?.text ?? last;
    calls.push({ instructions: body.instructions, said, history: JSON.stringify(body.input), model: body.model, effort: body.reasoning?.effort, tier: body.service_tier });
    const reply = said.includes("lunch") ? "NO_REPLY" : `heard ${calls.length}`;
    return new Response([
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}`,
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1}}}',
    ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch, portalApiCall: async () => [
    { id: "work", name: "Daily work", instructions: "CHECK-RESULT", pick: { provider: "openai", model: "gpt-5.4", effort: "", speed: "" } },
  ] });
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT", bot_id: "BSELF" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/users.info") {
        const user = new URLSearchParams(await req.text()).get("user");
        return Response.json(user === "UQUILL" ? { ok: true, user: { id: user, name: "quill", profile: { display_name: "Quill" } } } : { ok: false, error: "user_not_found" });
      }
      if (url.pathname === "/chat.postMessage") { posts.push(await req.json()); return Response.json({ ok: true, ts: `900.${posts.length}` }); }
      return Response.json({ ok: false });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  const slack = new SlackTransport(runtime, {
    botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}`, allowedUsers: ["UQUILL"],
    ...slackSettings(loadProfileConfig(root)),
  });
  await slack.start(); await until(() => sockets.length === 1);
  let n = 0;
  return {
    calls, posts,
    send(event: SlackEvent) {
      n += 1;
      sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: `e${n}`, payload: { event: {
        type: "message", channel_type: "channel", ts: `100.${n}`, ...event,
      } } }));
    },
    async stop() { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("a free-response channel hears untagged chatter, knows who spoke, and answers top-level or stays silent", async () => {
  const world = await slackWorld("");
  try {
    world.send({ user: "UQUILL", channel: "CFREE", text: "is the deploy green?" });
    await until(() => world.posts.length === 1);
    expect(world.posts[0]).toEqual({ channel: "CFREE", text: "heard 1" });
    expect(world.calls[0]!.said).toContain("<@UQUILL> (Quill)");
    expect(world.calls[0]!.said).toContain("you are <@UBOT>");
    expect(world.calls[0]!.instructions).toContain("FREE-CHANNEL-RULES");
    expect(world.calls[0]!.instructions).toContain("GLOBAL-SLACK-RULES");
    expect(world.calls[0]!.instructions).not.toContain("WORK-CHANNEL-RULES");

    world.send({ user: "UQUILL", channel: "CFREE", text: "anyone want lunch" });
    await until(() => world.calls.length === 2);
    // A reply under the bot's top-level post stays in its thread and continues the channel's chat.
    world.send({ user: "UQUILL", channel: "CFREE", text: "and staging?", thread_ts: "900.1", parent_user_id: "UBOT" });
    await until(() => world.posts.length === 2);
    expect(world.posts).toEqual([
      { channel: "CFREE", text: "heard 1" },
      { channel: "CFREE", thread_ts: "900.1", text: "heard 3" },
    ]);
    expect(world.calls[2]!.history).toContain("is the deploy green?");
  } finally { await world.stop(); }
});

test("outside free-response channels an untagged message is ignored and a mention gets only that channel's instructions", async () => {
  const world = await slackWorld("");
  try {
    world.send({ user: "UQUILL", channel: "COTHER", text: "is the deploy green?" });
    world.send({ user: "UQUILL", channel: "CWORK", text: "is the deploy green?" });
    await Bun.sleep(150);
    expect(world.calls).toEqual([]);
    world.send({ user: "UQUILL", channel: "CWORK", text: "<@UBOT> is the deploy green?" });
    await until(() => world.posts.length === 1);
    expect(world.posts).toEqual([{ channel: "CWORK", text: "heard 1" }]);
    expect(world.calls[0]!.instructions).toContain("WORK-CHANNEL-RULES");
    expect(world.calls[0]!.instructions).toContain("GLOBAL-SLACK-RULES");
    expect(world.calls[0]!.instructions).not.toContain("FREE-CHANNEL-RULES");
  } finally { await world.stop(); }
});

test("other bots are heard unless allow_bots is off, and the bot's own messages never are", async () => {
  for (const [setting, heard] of [["", true], ["      allow_bots: all", true], ["      allow_bots: none", false], ["      allow_bots: false", false]] as const) {
    const world = await slackWorld(setting);
    try {
      world.send({ user: "UBOT", bot_id: "BSELF", channel: "CFREE", text: "my own post" });
      world.send({ bot_id: "BSELF", subtype: "bot_message", channel: "CFREE", text: "my own webhook post" });
      world.send({ bot_id: "BOTHER", subtype: "bot_message", channel: "CFREE", text: "alert: deploy failed" });
      world.send({ user: "UOTHERBOT", bot_id: "BOTHER2", channel: "CFREE", text: "<@UBOT> can you look?" });
      await Bun.sleep(300);
      expect([setting, world.calls.map(c => c.said.split("\n").at(-1))]).toEqual([setting, heard ? ["alert: deploy failed", "can you look?"] : []]);
      if (heard) expect(world.calls[1]!.said).toContain("from <@UOTHERBOT>");
    } finally { await world.stop(); }
  }
});

test("a channel with a pinned model runs its chats on that model, effort and speed unless the chat picks its own", async () => {
  const world = await slackWorld("      allow_admin_from: UQUILL", "  channel_models: { CFREE: { provider: openai-codex, model: gpt-6.2-astra, effort: medium, speed: ultrafast } }");
  try {
    world.send({ user: "UQUILL", channel: "CFREE", text: "is the deploy green?" });
    await until(() => world.calls.length === 1);
    expect(world.calls[0]).toMatchObject({ model: "gpt-6.2-astra", effort: "medium", tier: "ultrafast" });

    world.send({ user: "UQUILL", channel: "CWORK", text: "<@UBOT> is the deploy green?" });
    await until(() => world.calls.length === 2);
    expect(world.calls[1]).toMatchObject({ model: "gpt-5.4", effort: undefined, tier: undefined });

    world.send({ user: "UQUILL", channel: "CFREE", text: "!model daily work" });
    await until(() => world.posts.some(p => p.channel === "CFREE" && p.text.includes("switched this chat to Daily work")));
    world.send({ user: "UQUILL", channel: "CFREE", text: "and staging?" });
    await until(() => world.calls.length === 3);
    expect(world.calls[2]).toMatchObject({ model: "gpt-5.4", effort: undefined, tier: undefined });
    expect(world.calls[2]!.instructions).toContain("CHECK-RESULT");
  } finally { await world.stop(); }
});
