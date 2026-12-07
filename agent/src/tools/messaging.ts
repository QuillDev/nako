import { join } from "node:path";
import { z } from "zod";
import { SLACK_NO_REPLY } from "../transports/slack-silence.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

export type SendMessageFn = (args: {
  target: string;
  message: string;
  mediaFiles?: string[];
  blocks?: Array<Record<string, unknown>>;
  sessionId: string;
  profile?: string;
  platform?: string;
  chatId?: string;
}) => Promise<Record<string, unknown>>;

/** What the Slack connector does besides posting; null when Slack isn't connected. */
export type SlackActions = {
  update(channel: string, ts: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void>;
  remove(channel: string, ts: string): Promise<void>;
  downloadFile(file: string, dir: string): Promise<string>;
  history(channel: string, threadTs?: string | null, limit?: number): Promise<Array<{ ts: string; user: string | null; text: string; thread_ts: string | null }>>;
};

const Blocks = z.array(z.record(z.string(), z.unknown())).optional()
  .describe("Slack only: Block Kit blocks to post as one message (e.g. a data_visualization chart); `message` becomes the notification fallback. Markdown tables need no blocks.");

/** A Slack target, `slack:<channel>` or `slack:<channel>:<thread_ts>`, as its channel. */
function slackChannel(target: string): string {
  const [platform, channel] = target.trim().split(":");
  if (platform !== "slack" || !channel) throw new Error("target must be slack:<channel_id>");
  return channel;
}

/** Sends a message to another chat or platform (portal:new, portal:<chat>, portal:inbox, discord, slack:<channel>, origin). */
export function createMessagingTools(send: SendMessageFn, slack?: () => SlackActions | null): RegisteredTool[] {
  const connected = () => {
    const actions = slack?.();
    if (!actions) throw new Error("Slack isn't connected");
    return actions;
  };
  const tools = [
    defineTool({
      name: "send_message",
      description:
        "Send a message to a connected platform or chat target: 'portal:new' (posts into a new portal chat but starts no agent turn; for a working thread use spawn_thread), 'portal:inbox', 'portal:<chat_id>' or 'portal:<session_id>' for an existing portal thread, 'discord', 'discord:<channel_id>', 'slack', 'slack:<channel_id>', 'slack:<channel_id>:<thread_ts>', or 'origin'. Write markdown; the connector converts it (Slack tables become table blocks). Optional media_files attaches local image/file paths. Slack returns the posted message ts values for slack_message edits. For Slack, if no message is warranted, skip the call or pass only NO_REPLY without attachments.",
      parameters: z.object({
        target: z.string().min(1),
        message: z.string(),
        media_files: z.array(z.string()).optional(),
        blocks: Blocks,
      }),
      execute: async (args, ctx) => {
        const text = [args.message, ...(args.media_files ?? []).map((p) => `MEDIA:${p}`)].filter(Boolean).join("\n");
        const target = args.target.trim();
        const platform = target === "origin" ? ctx.platform : target.split(":")[0];
        if (platform === "slack" && text.trim() === SLACK_NO_REPLY) return { ok: true, skipped: true };
        if (!text.trim() && !args.blocks?.length) return { error: "Message and media_files are both empty" };
        if (args.blocks?.length && platform !== "slack") return { error: "blocks only work for Slack targets" };
        return send({
          target: args.target,
          message: text,
          mediaFiles: args.media_files,
          blocks: args.blocks,
          sessionId: ctx.sessionId,
          profile: ctx.profileName,
          platform: ctx.platform,
          chatId: ctx.chatId,
        });
      },
    }),
  ];
  if (!slack) return tools;
  return [
    ...tools,
    defineTool({
      name: "slack_message",
      description:
        "Edit or delete a message the bot already posted in Slack, through the connector. action 'edit' replaces its text with new markdown (converted like send_message, tables included; optional blocks), 'delete' removes it. Use edit to fix or extend a sent message instead of posting a second one.",
      parameters: z.object({
        action: z.enum(["edit", "delete"]),
        target: z.string().min(1).describe("slack:<channel_id>"),
        ts: z.string().min(1).describe("The message's ts, from send_message or the channel history"),
        message: z.string().optional(),
        blocks: Blocks,
      }),
      execute: async (args) => {
        const channel = slackChannel(args.target);
        if (args.action === "delete") {
          await connected().remove(channel, args.ts);
          return { ok: true, deleted: args.ts };
        }
        if (!args.message?.trim() && !args.blocks?.length) return { error: "edit needs a message" };
        await connected().update(channel, args.ts, args.message ?? "", args.blocks);
        return { ok: true, edited: args.ts };
      },
    }),
    defineTool({
      name: "slack_file_download",
      description: "Download a file someone posted in Slack (its file id like F0123, or its url_private_download) with the bot's access. Returns the local path; open images with vision_analyze.",
      parameters: z.object({ file: z.string().min(1) }),
      execute: async (args, ctx) => ({ ok: true, path: await connected().downloadFile(args.file.trim(), join(ctx.profileHome, "attachments", "slack")) }),
    }),
  ];
}
