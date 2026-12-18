import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { defineTool } from "../../../../agent/src/tools/registry.ts";
import type { NakoRuntime, TurnRequest } from "../runtime.ts";

export function threadLinkTools(runtime: NakoRuntime, request: TurnRequest, config: AppConfig) {
  const event = request.slackEvent;
  const access = event?.threadLinks;
  const { source, user_id: user, chat_id: chat, id } = request.session;
  if (!event?.internal || !access || source !== "slack" || !user || access.user !== user || access.channel !== chat?.split(":")[0] ||
      !config.slack?.thread_links?.some(rule => rule.team === event.team && rule.channel === access.channel &&
        rule.user === user && rule.source === access.source)) return [];
  return [defineTool({
    name: "find_my_slack_thread",
    description: "Find Slack links to the sender's own earlier messages. Use a distinctive literal phrase from their current request. Returns links only, not a complete search.",
    parameters: z.strictObject({ query: z.string().trim().min(3).max(100).regex(/^[\p{L}\p{N} .-]+$/u) }),
    execute: async (args, caller) => {
      const phrase = args.query.toLowerCase();
      if (caller.sessionId !== id || !event.length || !request.text.slice(-event.length).toLowerCase().includes(phrase)) {
        return { error: "Use a literal phrase from the current request." };
      }
      const rows = await runtime.platformLog.query({ platform: "slack", channel: access.source, user, kinds: ["message"], text: phrase, limit: 3 });
      return { links: await access.find(phrase, rows) };
    },
  })];
}
