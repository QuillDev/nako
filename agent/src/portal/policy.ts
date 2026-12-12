import { deliveryCheck, describeTaskOrigin, postedTo, readTaskOrigin } from "./task-origin.ts";
import type { TurnPolicy } from "../agent/profile-context.ts";
import { type AppConfig, slackSettings } from "../config/index.ts";
import type { ModuleChat } from "../modules/api.ts";
import type { NakoRuntime, TurnRequest } from "../runtime.ts";
import { discordGuest, discordGuestHint, discordSenderHint } from "../transports/discord.ts";
import { slackSenderHint, slackSilenceHint } from "../transports/slack-silence.ts";

/** How to find what isn't in context; search_context's own description holds the row shape. */
const LOOKUP_HINT = "Finding what isn't in your context: before answering about earlier work, a person, a decision, a doc, or anything Slack or Discord said, look it up instead of guessing. First decide where the answer most likely lives from what's asked (a decision or ask: Slack, Discord and past chats; a spec, plan or number: docs; a meeting: Calendar, then docs; whether something shipped: GitHub; ledger facts: the ERP docs and the data). search_context searches chats, Slack, Discord and cached docs in one call; start there with plain words, narrow with channels, dates or sql, then read the matching thread or doc. Then check the other sources (Gmail, Calendar, GitHub, live data, Drive beyond the cache) before saying it isn't there. If nothing turns up, say where you looked and offer to ask whoever would know.";

const GUEST_TOOLS = new Set(["web_search"]);

/** The prompt hints the modules a profile has on give one chat. */
export type ModulePrompt = (profile: string, config: AppConfig, chat: ModuleChat) => Promise<string>;

export async function turnPolicy(runtime: NakoRuntime, request: TurnRequest, config: AppConfig, modulePrompt?: ModulePrompt): Promise<TurnPolicy> {
  const guest = request.session.source === "discord" && discordGuest(request.session.user_id, await runtime.access.get(request.profile, "discord-owners"));
  const slack = slackSettings(config);
  const channel = (request.session.chat_id ?? "").split(":")[0]!;
  const extra =
    request.session.source === "portal"
      ? "You are chatting in the user's private Nako Portal app. The user tags chats as @session:<id> (read it with session_search session_id) and chat groups as @group:<id> (read it with group_overview)."
      : request.session.source === "slack"
        ? [slackSilenceHint, slackSenderHint, slack.append, slack.channelPrompts[channel]].filter(Boolean).join("\n\n")
        : request.session.source === "discord"
          ? [discordSenderHint, guest ? discordGuestHint : ""].filter(Boolean).join("\n\n")
          : undefined;
  const { id: session, source, chat_id: chatId, user_id: userId } = request.session;
  const hints = await modulePrompt?.(request.profile, config, { session, source, chatId, userId: userId ?? null });
  const instructions = [extra, hints].filter(Boolean).join("\n\n") || undefined;
  if (guest) return { guest: true, tools: GUEST_TOOLS, instructions };
  const origin = await readTaskOrigin(runtime.store, request.session.id);
  return {
    guest: false,
    instructions: [instructions, LOOKUP_HINT].filter(Boolean).join("\n\n"),
    turnInstructions: origin ? describeTaskOrigin(origin) : undefined,
    // A thread can receive its reply target while it is already running.
    checkDelivery: async tools => {
      const current = await readTaskOrigin(runtime.store, request.session.id);
      if (!current || tools.some(p => postedTo(p.name, p.args, p.result, current.replyTo))) return null;
      return deliveryCheck(current);
    },
  };
}
