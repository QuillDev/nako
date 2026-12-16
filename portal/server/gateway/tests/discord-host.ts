import type { DiscordHost } from "../modules/discord/transport.ts";
import type { NakoRuntime } from "../runtime.ts";

/** What the Discord module's context gives its connection, straight over a runtime, for tests that never connect. */
export function discordHost(runtime: NakoRuntime): DiscordHost {
  return {
    config: () => runtime.config.get(),
    access: (list) => runtime.access.get(list),
    log: (event) => runtime.platformLog.record(event),
    inbound: (message, sink) => runtime.handleInbound(message, sink),
    votes: {
      cast: (vote) => runtime.votes.cast(vote),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    bot: (id) => runtime.gatewayView.knowBot("discord", id),
  };
}
