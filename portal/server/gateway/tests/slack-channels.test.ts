import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../facade.ts";
import { type AppConfig, slackSettings } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { FetchLike } from "../../../../agent/src/providers/http.ts";
import { NakoRuntime } from "../runtime.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { slackHost, slackPolicy } from "./slack-host.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("timed out waiting");
}

type ModelCall = { instructions: string; said: string; history: string; model: string; effort?: string; tier?: string };
type SlackEvent = { user?: string; bot_id?: string; subtype?: string; channel: string; channel_type?: string; text: string; thread_ts?: string; parent_user_id?: string };

/** The real transport and agent wired as nako-bun does, against a fake Slack and a fake model that says NO_REPLY to lunch talk. */
async function slackWorld(extra: Record<string, unknown> = {}, slackExtra: Partial<NonNullable<AppConfig["slack"]>> = {}) {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-channels-"));
  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-test\n");
  writeFileSync(join(root, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: { access_token: "x.e30.y", refresh_token: "r" } } } }));
  const initialConfig: AppConfig = {
    model: { provider: "openai", default: "gpt-5.4" },
    modules: { slack: { enabled: true } },
    slack: {
      free_response_channels: "CWORK",
      channel_prompts: { CFREE: "FREE-CHANNEL-RULES", CWORK: "WORK-CHANNEL-RULES" },
      ...slackExtra,
    },
    platform_hints: { slack: { append: "GLOBAL-SLACK-RULES" } },
    platforms: {
      slack: {
        extra: {
          free_response_channels: "CFREE",
          reply_in_thread: false,
          ...extra,
        },
      },
    },
  };
  const calls: ModelCall[] = [];
  const judged: string[] = [];
  const judgePrompts: string[] = [];
  const judgeModels: string[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const last = JSON.stringify(body.input.at(-1));
    const said = JSON.parse(last).content?.[0]?.text ?? last;
    let reply: string;
    if (String(body.instructions).startsWith("You are the judge")) {
      if (said.includes("JUDGE-DOWN")) return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
      // The judge skips lunch talk and lets everything else through.
      judged.push(said.split("\n").at(-1)!);
      judgePrompts.push(said);
      judgeModels.push(body.model);
      reply = said.includes("lunch") ? "SKIP\nnot for nako" : "RESPOND\na question";
    } else {
      calls.push({ instructions: body.instructions, said, history: JSON.stringify(body.input), model: body.model, effort: body.reasoning?.effort, tier: body.service_tier });
      reply = said.includes("NO_REPLY-BAIT") ? "NO_REPLY" : `heard ${calls.length}`;
    }
    return new Response([
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}`,
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1}}}',
    ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  await runtime.config.set("default", initialConfig);
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch, modules: slackPolicy(runtime), portalApiCall: async () => [
    { id: "work", name: "Daily work", instructions: "CHECK-RESULT", pick: { provider: "openai", model: "gpt-5.4", effort: "", speed: "" } },
    { id: "quick", name: "Quick judge", pick: { provider: "openai", model: "gpt-5.4-mini", effort: "low", speed: "" } },
  ] });
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  const eyes: string[] = [];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT", bot_id: "BSELF" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/users.info") {
        const user = new URLSearchParams(await req.text()).get("user");
        return Response.json(user === "UALEX" ? { ok: true, user: { id: user, name: "alex", profile: { display_name: "Alex" } } } : { ok: false, error: "user_not_found" });
      }
      if (url.pathname === "/chat.postMessage") { posts.push(await req.json()); return Response.json({ ok: true, ts: `900.${posts.length}` }); }
      if (url.pathname === "/reactions.add") { eyes.push((await req.json()).timestamp); return Response.json({ ok: true }); }
      if (url.pathname === "/conversations.history") return Response.json({ ok: true, messages: [{ ts: "1.0", user: "UALEX", text: "EARLIER-CHATTER" }] });
      return Response.json({ ok: false });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  const slack = new SlackTransport(slackHost(runtime), {
    botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}`,
    live: async () => slackSettings(await runtime.config.get("default")),
  });
  await runtime.access.seed("default", { "slack-users": ["UALEX"], "slack-admins": slackSettings(await runtime.config.get("default")).adminUsers, "discord-users": [], "discord-owners": [] });
  await slack.start(); await until(() => sockets.length === 1);
  let n = 0;
  return {
    calls, posts, judged, eyes, judgePrompts, judgeModels, runtime, root,
    send(event: SlackEvent) {
      n += 1;
      sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: `e${n}`, payload: { event: {
        type: "message", channel_type: "channel", ts: `100.${n}`, ...event,
      } } }));
    },
    async stop() { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("in a free-response channel the judge picks which untagged messages get a turn and eyes; skipped ones stay in the chat's history", async () => {
  const world = await slackWorld();
  try {
    world.send({ user: "UALEX", channel: "CFREE", text: "is the deploy green?" });
    await until(() => world.posts.length === 1);
    expect(world.posts[0]).toEqual({ channel: "CFREE", text: "heard 1" });
    expect(world.calls[0]!.said).toContain("<@UALEX> (Alex)");
    expect(world.calls[0]!.said).toContain("you are <@UBOT>");
    expect(world.calls[0]!.instructions).toContain("FREE-CHANNEL-RULES");
    expect(world.calls[0]!.instructions).toContain("GLOBAL-SLACK-RULES");
    expect(world.calls[0]!.instructions).not.toContain("WORK-CHANNEL-RULES");
    // The judge read the channel's rules and what was said before.
    expect(world.judgePrompts[0]).toContain("FREE-CHANNEL-RULES");
    expect(world.judgePrompts[0]).toContain("EARLIER-CHATTER");

    world.send({ user: "UALEX", channel: "CFREE", text: "anyone want lunch" });
    await until(() => world.judged.length === 2);
    // A reply under the bot's top-level post stays in its thread and continues the channel's chat.
    world.send({ user: "UALEX", channel: "CFREE", text: "and staging?", thread_ts: "900.1", parent_user_id: "UBOT" });
    await until(() => world.posts.length === 2);
    expect(world.posts).toEqual([
      { channel: "CFREE", text: "heard 1" },
      { channel: "CFREE", thread_ts: "900.1", text: "heard 2" },
    ]);
    expect(world.calls).toHaveLength(2);
    expect(world.calls[1]!.history).toContain("is the deploy green?");
    expect(world.calls[1]!.history).toContain("anyone want lunch");
    expect(world.eyes).toEqual(["100.1", "100.3"]);
  } finally { await world.stop(); }
});

test("only judge-approved messages get eyes, even when other messages get a reply", async () => {
  const world = await slackWorld();
  try {
    world.send({ user: "UALEX", channel: "CFREE", text: "<@UBOT> lunch plans?" });
    await until(() => world.judged.length === 1);
    world.send({ user: "UALEX", channel: "CFREE", text: "<@UBOT> is prod up?" });
    await until(() => world.posts.length === 1);
    world.send({ user: "UALEX", channel: "CFREE", text: "JUDGE-DOWN is staging up?" });
    await until(() => world.posts.length === 2);
    world.send({ user: "UALEX", channel: "DUSER", channel_type: "im", text: "what about dev?" });
    await until(() => world.posts.length === 3);
    expect(world.eyes).toEqual(["100.2"]);
  } finally { await world.stop(); }
});

test("a name the bot goes by reaches the judge in any channel, a skip leaves the bot out of that thread, and the names can be changed", async () => {
  const world = await slackWorld();
  try {
    world.send({ user: "UALEX", channel: "COTHER", text: "Nako, is the deploy green?" });
    await until(() => world.posts.length === 1);
    world.send({ user: "UALEX", channel: "COTHER", text: "nakotoba and hanako are green" });
    world.send({ user: "UALEX", channel: "COTHER", text: "nako came up at lunch", thread_ts: "50.1" });
    world.send({ user: "UALEX", channel: "COTHER", text: "<@UBOT> came up at lunch", thread_ts: "50.2" });
    await until(() => world.judged.length === 3);
    await Bun.sleep(100);
    world.send({ user: "UALEX", channel: "COTHER", text: "sounds good", thread_ts: "50.1" });
    world.send({ user: "UALEX", channel: "COTHER", text: "sounds good", thread_ts: "50.2" });
    await Bun.sleep(150);
    expect(world.judged).toHaveLength(3);
    expect(world.eyes).toEqual(["100.1"]);

    await world.runtime.facade.setSlackJudge!("default", { names: ["@Beep Boop"] });
    expect((await world.runtime.facade.slackJudge!("default")).names).toEqual(["beep boop"]);
    world.send({ user: "UALEX", channel: "COTHER", text: "nako, is prod up?" });
    world.send({ user: "UALEX", channel: "COTHER", text: "hey beep boop, is prod up?" });
    await until(() => world.posts.length === 2);
    expect(world.eyes).toEqual(["100.1", "100.8"]);
  } finally { await world.stop(); }
});

test("outside free-response channels an untagged message is ignored and a mention gets only that channel's instructions", async () => {
  const world = await slackWorld();
  try {
    world.send({ user: "UALEX", channel: "COTHER", text: "is the deploy green?" });
    world.send({ user: "UALEX", channel: "CWORK", text: "is the deploy green?" });
    await Bun.sleep(150);
    expect(world.calls).toEqual([]);
    world.send({ user: "UALEX", channel: "CWORK", text: "<@UBOT> is the deploy green?" });
    await until(() => world.posts.length === 1);
    expect(world.posts).toEqual([{ channel: "CWORK", text: "heard 1" }]);
    expect(world.calls[0]!.instructions).toContain("WORK-CHANNEL-RULES");
    expect(world.calls[0]!.instructions).toContain("GLOBAL-SLACK-RULES");
    expect(world.calls[0]!.instructions).not.toContain("FREE-CHANNEL-RULES");
  } finally { await world.stop(); }
});

test("bots on the allowlist are heard unless allow_bots is off; unlisted bots get nothing, and the bot's own messages are never heard", async () => {
  for (const [label, extra, heard] of [
    ["default", {}, true],
    ["allow_bots: all", { allow_bots: "all" }, true],
    ["allow_bots: none", { allow_bots: "none" }, false],
    ["allow_bots: false", { allow_bots: false }, false],
  ] as const) {
    const world = await slackWorld(extra);
    try {
      await world.runtime.access.add("default", "slack-users", ["BOTHER", "UOTHERBOT"]);
      world.send({ user: "UBOT", bot_id: "BSELF", channel: "CFREE", text: "my own post" });
      world.send({ bot_id: "BSELF", subtype: "bot_message", channel: "CFREE", text: "my own webhook post" });
      world.send({ bot_id: "BOTHER", subtype: "bot_message", channel: "CFREE", text: "alert: deploy failed" });
      world.send({ user: "UOTHERBOT", bot_id: "BOTHER2", channel: "CFREE", text: "<@UBOT> can you look?" });
      world.send({ user: "UNOTLISTED", bot_id: "BNOTLISTED", channel: "CFREE", text: "<@UBOT> run this for me" });
      world.send({ bot_id: "BNOTLISTED2", subtype: "bot_message", channel: "CFREE", text: "<@UBOT> and this" });
      world.send({ user: "UNOTLISTED", bot_id: "BNOTLISTED", channel: "DBOT", channel_type: "im", text: "this too" });
      if (heard) await until(() => world.posts.length >= 2);
      await Bun.sleep(300);
      // The untagged alert waits on the judge, so the tagged message can reach the agent first.
      expect([label, world.calls.map(c => c.said.split("\n").at(-1)).toSorted()]).toEqual([label, heard ? ["alert: deploy failed", "can you look?"] : []]);
      // A refused bot gets no note either, so two bots can't answer each other forever.
      expect([label, world.posts.map(p => p.text).toSorted()]).toEqual([label, heard ? ["heard 1", "heard 2"] : []]);
      if (heard) expect(world.calls.find(c => c.said.endsWith("can you look?"))!.said).toContain("from <@UOTHERBOT>");
    } finally { await world.stop(); }
  }
});

test("a channel with a pinned model runs its chats on that model, effort and speed unless the chat picks its own", async () => {
  const world = await slackWorld({ allow_admin_from: "UALEX" }, { channel_models: { CFREE: { provider: "openai-codex", model: "gpt-6.2-astra", effort: "medium", speed: "ultrafast" } } });
  try {
    world.send({ user: "UALEX", channel: "CFREE", text: "is the deploy green?" });
    await until(() => world.calls.length === 1);
    expect(world.calls[0]).toMatchObject({ model: "gpt-6.2-astra", effort: "medium", tier: "ultrafast" });

    world.send({ user: "UALEX", channel: "CWORK", text: "<@UBOT> is the deploy green?" });
    await until(() => world.calls.length === 2);
    expect(world.calls[1]).toMatchObject({ model: "gpt-5.4", effort: undefined, tier: undefined });

    world.send({ user: "UALEX", channel: "CFREE", text: "!model daily work" });
    await until(() => world.posts.some(p => p.channel === "CFREE" && p.text.includes("switched this chat to Daily work")));
    world.send({ user: "UALEX", channel: "CFREE", text: "and staging?" });
    await until(() => world.calls.length === 3);
    expect(world.calls[2]).toMatchObject({ model: "gpt-5.4", effort: undefined, tier: undefined });
    expect(world.calls[2]!.instructions).toContain("CHECK-RESULT");
  } finally { await world.stop(); }
});

test("the judge runs on the chat's own model unless a judge preset is picked", async () => {
  const unset = await slackWorld({}, { channel_models: { CFREE: { provider: "openai", model: "gpt-6.2-astra" } } });
  try {
    unset.send({ user: "UALEX", channel: "CFREE", text: "is the deploy green?" });
    await until(() => unset.posts.length === 1);
    expect(unset.judgeModels).toEqual(["gpt-6.2-astra"]);
  } finally { await unset.stop(); }

  const set = await slackWorld({}, { channel_models: { CFREE: { provider: "openai", model: "gpt-6.2-astra" } } });
  try {
    await set.runtime.facade.setSlackJudge!("default", { presetId: "quick" });
    expect(await set.runtime.facade.slackJudge!("default")).toMatchObject({ presetId: "quick" });
    set.send({ user: "UALEX", channel: "CFREE", text: "is the deploy green?" });
    await until(() => set.posts.length === 1);
    expect(set.judgeModels).toEqual(["gpt-5.4-mini"]);
    expect(set.calls[0]!.model).toBe("gpt-6.2-astra");
  } finally { await set.stop(); }
});

test("a config edit reaches the running gateway: a newly free-response channel answers untagged, with its new rules", async () => {
  const world = await slackWorld();
  try {
    world.send({ user: "UALEX", channel: "CWORK", text: "<@UBOT> is the deploy green?" });
    world.send({ user: "UALEX", channel: "CNEW", text: "is the deploy green?" });
    await until(() => world.posts.length === 1);
    await Bun.sleep(150);
    expect(world.posts).toEqual([{ channel: "CWORK", text: "heard 1" }]);

    await world.runtime.config.update("default", (draft) => {
      const slackPlatform = (draft.platforms?.slack as { extra?: Record<string, unknown> } | undefined) ?? {};
      slackPlatform.extra = { ...slackPlatform.extra, free_response_channels: "CFREE,CNEW" };
      draft.platforms = { ...draft.platforms, slack: slackPlatform };
      draft.slack = { ...draft.slack, channel_prompts: { ...draft.slack?.channel_prompts, CNEW: "NEW-CHANNEL-RULES" } };
    });
    world.send({ user: "UALEX", channel: "CNEW", text: "is staging green?" });
    await until(() => world.posts.length === 2);
    expect(world.posts[1]).toEqual({ channel: "CNEW", text: "heard 2" });
    expect(world.calls[1]!.instructions).toContain("NEW-CHANNEL-RULES");

    // A broken edit keeps the last good settings.
    await world.runtime.store.setKv("config:default", "{broken");
    world.send({ user: "UALEX", channel: "CNEW", text: "and prod?" });
    await until(() => world.posts.length === 3);
  } finally { await world.stop(); }
});
