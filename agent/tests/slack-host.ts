import { ModuleHost } from "../src/modules/host.ts";
import { slack } from "../src/modules/slack/index.ts";
import type { SlackHost } from "../src/modules/slack/transport.ts";
import type { ModulePolicy } from "../src/portal/policy.ts";
import type { NakoRuntime, SlackJudgeInput } from "../src/runtime.ts";

/** What the Slack module's context gives its connection, straight over a runtime, for tests that drive the connection alone. */
export function slackHost(runtime: NakoRuntime, profile = "default"): SlackHost {
  return {
    profile,
    access: (list) => runtime.access.get(profile, list),
    log: (event) => runtime.platformLog.record({ ...event, profile }),
    votes: {
      cast: (vote) => runtime.votes.cast({ ...vote, profile }),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    chats: {
      accept: (message, sink) => runtime.acceptInbound({ ...message, profile }, sink),
      record: (message) => runtime.recordInbound({ ...message, profile }),
      find: (platform, chatId) => runtime.findChat(platform, chatId, profile),
      ensure: (platform, chatId, options) => runtime.ensureChat(platform, chatId, { ...options, profile }),
    },
    kv: { get: (key) => runtime.store.getKv(key), set: (key, value) => runtime.store.setKv(key, value) },
    get judgeSlack() {
      const judge = runtime.facade.judgeSlack;
      return judge && ((input: SlackJudgeInput) => judge.call(runtime.facade, profile, input));
    },
    bot: (id) => runtime.gatewayView.knowBot("slack", id),
  };
}

/** The prompt policy the gateway gives the agent, with only the Slack module, for tests that read what a Slack turn is told. */
export function slackPolicy(runtime: NakoRuntime): ModulePolicy {
  const host = new ModuleHost({ runtime, modules: [slack], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
  return { prompt: (profile, config, chat) => host.prompt(profile, config, chat), restricted: (profile, config, chat) => host.restricted(profile, config, chat) };
}
