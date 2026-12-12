import type { DiscordHost } from "../src/modules/discord/transport.ts";
import type { NakoRuntime } from "../src/runtime.ts";

/** What the Discord module's context gives its connection, straight over a runtime, for tests that never connect. */
export function discordHost(runtime: NakoRuntime, profile = "default"): DiscordHost {
  return {
    profile,
    access: (list) => runtime.access.get(profile, list),
    log: (event) => runtime.platformLog.record({ ...event, profile }),
    inbound: (message, sink) => runtime.handleInbound({ ...message, profile }, sink),
    votes: {
      cast: (vote) => runtime.votes.cast({ ...vote, profile }),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    bot: (id) => runtime.gatewayView.knowBot("discord", id),
  };
}
