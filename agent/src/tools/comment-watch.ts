import { z } from "zod";
import { CommentWatchStore, driveFileId, watchFile } from "../docs/comment-watch.ts";
import type { SessionStore } from "../db/sessions.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

export function createCommentWatchTools(deps: { sessions: SessionStore }): RegisteredTool[] {
  return [
    defineTool({
      name: "comment_watch",
      description:
        "Watch Google Drive files (sheets, docs, slides) for comments that ask Nako something. New asks go to the file's home thread, which is this chat unless `home` names another portal session. list shows every watched file; add takes a Drive link or file id; remove stops watching one.",
      deferred: true,
      parameters: z.object({
        action: z.enum(["list", "add", "remove"]),
        file: z.string().optional().describe("Drive link or file id, for add and remove"),
        home: z.string().optional().describe("Portal session id of the home thread; defaults to this chat"),
      }),
      execute: async ({ action, file, home }, ctx) => {
        const watched = new CommentWatchStore(deps.sessions, ctx.profileName);
        if (action === "list") return { files: await watched.list() };
        if (!file) return { error: "Say which file (a Drive link or id)" };
        if (action === "remove") {
          const id = driveFileId(file);
          return { removed: id ? await watched.remove(id) : false };
        }
        const target = home || ctx.sessionId;
        const session = await deps.sessions.getSession(target);
        if (session?.source !== "portal") return { error: "The home thread has to be a portal chat; pass `home` with a portal session id" };
        return { watching: await watchFile(watched, ctx.profileHome, file, target) };
      },
    }),
  ];
}
