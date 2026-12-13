/** Talks with people on Slack over Socket Mode: one bot connection per profile that has it on. */
import { z } from "zod";
import { defineModule, slackSenderHint, slackSettings, slackSilenceHint } from "../api.ts";
import { createSlackTools } from "./tools.ts";
import { resolveSlackAccount, type SlackOptions, SlackTransport } from "./transport.ts";

/** `connection` points the bot at another Slack, like a test's. */
export function createSlack(connection: Pick<SlackOptions, "apiUrl" | "fetch"> = {}) {
  /** Each profile's running connection, which its tools edit and download through; a retiring Nako keeps it to finish its turns. */
  const transports = new Map<string, SlackTransport>();
  return defineModule({
    name: "slack",
    title: "Slack",
    settings: z.object({
      my_account: z.string().regex(/^(?:[UW][A-Z0-9]+)?$/).default("").meta({ label: "My account", kind: "text" }),
    }),
    account: (ctx, id) => resolveSlackAccount(connection, ctx.env("SLACK_BOT_TOKEN"), id),
    tools: (ctx) => createSlackTools(() => transports.get(ctx.profile) ?? null),
    prompt: async (ctx, chat) => {
      if (chat.source !== "slack") return undefined;
      const slack = slackSettings(await ctx.config());
      return [slackSilenceHint, slackSenderHint, slack.append, slack.channelPrompts[(chat.chatId ?? "").split(":")[0]!]].filter(Boolean).join("\n\n");
    },
    start: async (ctx) => {
      const botToken = ctx.env("SLACK_BOT_TOKEN");
      const appToken = ctx.env("SLACK_APP_TOKEN");
      if (!botToken || !appToken) throw new Error("set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in this profile's .env");
      let transport: SlackTransport | null = null;
      const link = ctx.connect("slack", {
        deliver: (to, text, blocks) => transport!.send(to.chatId, text, to.threadId, blocks),
        sink: (chatId, replyThread) => transport!.resumeSink(chatId, replyThread),
        directMessage: (id) => transport!.directMessage(id),
        dmChannel: (chatId) => /^D[A-Z0-9]+$/.test(chatId) ? chatId : null,
        channelName: (channel) => transport!.channelName(channel),
        history: (channel, thread, limit) => transport!.history(channel, thread, limit),
      });
      const slack = new SlackTransport({ ...ctx, bot: link.bot }, {
        ...connection, botToken, appToken, myAccount: ctx.settings.my_account,
        homeChannel: ctx.env("SLACK_HOME_CHANNEL") ?? null,
        homeThread: ctx.env("SLACK_HOME_CHANNEL_THREAD_ID") ?? null,
        live: async () => slackSettings(await ctx.config()),
      });
      transport = slack;
      transports.set(ctx.profile, slack);
      slack.start().catch((error: unknown) => console.error("slack: couldn't start", error));
      console.log("slack: connecting");
      return {
        stop: () => {
          slack.stop();
          if (transports.get(ctx.profile) === slack) transports.delete(ctx.profile);
        },
        // Socket Mode has no session to resume: the next Nako connects anew, and this one keeps posting for the turns it finishes.
        suspend: () => { slack.stop(); return null; },
      };
    },
  });
}

export const slack = createSlack();
