import { z } from "zod";
import { defineTool, type RegisteredTool } from "./registry.ts";

export type SendMessageFn = (args: {
  target: string;
  message: string;
  mediaFiles?: string[];
  sessionId: string;
  platform?: string;
  chatId?: string;
}) => Promise<Record<string, unknown>>;

/** Sends a message to another chat or platform (portal:new, portal:<chat>, portal:inbox, discord, slack:<channel>, origin). */
export function createMessagingTools(send: SendMessageFn): RegisteredTool[] {
  return [
    defineTool({
      name: "send_message",
      description:
        "Send a message to a connected platform or chat target: 'portal:new' (starts a new portal thread), 'portal:inbox', 'portal:<chat_id>', 'discord', 'discord:<channel_id>', 'slack', 'slack:<channel_id>', 'slack:<channel_id>:<thread_ts>', or 'origin'. Optional media_files attaches local image/file paths.",
      parameters: z.object({
        target: z.string().min(1),
        message: z.string(),
        media_files: z.array(z.string()).optional(),
      }),
      execute: async (args, ctx) => {
        const text = [args.message, ...(args.media_files ?? []).map((p) => `MEDIA:${p}`)].filter(Boolean).join("\n");
        if (!text.trim()) return { error: "Message and media_files are both empty" };
        return send({
          target: args.target,
          message: text,
          mediaFiles: args.media_files,
          sessionId: ctx.sessionId,
          platform: ctx.platform,
          chatId: ctx.chatId,
        });
      },
    }),
  ];
}
