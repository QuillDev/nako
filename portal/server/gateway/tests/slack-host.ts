import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { ModuleHost } from "../modules/host.ts";
import { slack } from "../modules/slack/index.ts";
import type { SlackHost } from "../modules/slack/transport.ts";
import type { ModulePolicy } from "../policy.ts";
import type { NakoRuntime, SlackJudgeInput } from "../runtime.ts";

export async function linkSlack(runtime: NakoRuntime, userId: string) {
  const bindings = new ChatBindings(runtime.store);
  const member = `member-${userId}`;
  await runtime.store.setKv(`portal:role:${member}`, "user");
  if (!await bindings.assign(member, "slack", userId)) throw new Error("Could not bind Slack test account");
  return (await bindings.resolve("slack", userId))!.token;
}

export async function slackUser(req: Request, fields: Record<string, unknown> = {}) {
  const id = (await req.formData()).get("user");
  return Response.json({ ok: true, user: { id, is_bot: false, deleted: false, ...fields } });
}

/** What the Slack module's context gives its connection, straight over a runtime, for tests that drive the connection alone. */
export function slackHost(runtime: NakoRuntime): SlackHost {
  const bindings = new ChatBindings(runtime.store);
  return {
    binding: async id => (await bindings.resolve("slack", id))?.token ?? null,
    containsCode: text => bindings.containsCode(text),
    linkCode: id => bindings.issue("slack", id),
    config: () => runtime.config.get(),
    access: (list) => runtime.access.get(list),
    recentEvents: (channel, thread) => runtime.platformLog.query({ platform: "slack", channel, thread }),
    log: (event) => runtime.platformLog.record(event),
    votes: {
      cast: (vote) => runtime.votes.cast(vote),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    chats: {
      accept: (message, sink) => runtime.acceptInbound(message, sink),
      record: (message) => runtime.recordInbound(message),
      find: (platform, chatId) => runtime.findChat(platform, chatId),
      ensure: (platform, chatId, options) => runtime.ensureChat(platform, chatId, options),
    },
    kv: { get: (key) => runtime.store.getKv(key), set: (key, value) => runtime.store.setKv(key, value) },
    get judgeSlack() {
      const judge = runtime.facade.judgeSlack;
      return judge && ((input: SlackJudgeInput) => judge.call(runtime.facade, input));
    },
    bot: (id) => runtime.gatewayView.knowBot("slack", id),
  };
}

/** The prompt policy the gateway gives the agent, with only the Slack module, for tests that read what a Slack turn is told. */
export function slackPolicy(runtime: NakoRuntime): ModulePolicy {
  return new ModuleHost({ runtime, modules: [slack], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
}
