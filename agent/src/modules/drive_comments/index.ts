/** Brings Google Drive comments to Nako: asks on watched files go to each file's home thread, and Nako's replies show in the inbox. */
import { z } from "zod";
import { defineModule, googleBackendFor } from "../api.ts";
import { commentTools } from "./tools.ts";
import { checkFiles, type CommentSource, watchFile, WatchedFiles } from "./watch.ts";

const Settings = z.object({
  interval_seconds: z.number().min(30).default(120).meta({ label: "Check every (seconds)", kind: "number" }),
});

export function createDriveComments(source: CommentSource) {
  return defineModule({
    name: "drive_comments",
    title: "Google Drive Comment Channel",
    settings: Settings,
    storePrefix: "comment_watch:",
    tools: (ctx) => commentTools(ctx, source),
    methods: (ctx) => ({
      list: () => new WatchedFiles(ctx).list(),
      add: async (file, home) => {
        const session = String(home ?? "");
        if (!(await ctx.isThread(session))) throw new Error("Pick a portal chat as the home thread");
        return watchFile(ctx, source, String(file ?? ""), session);
      },
      remove: (id) => new WatchedFiles(ctx).remove(String(id ?? "")),
    }),
    start: async (ctx) => {
      ctx.every(ctx.settings.interval_seconds * 1000, () => checkFiles(ctx, source));
      return {};
    },
  });
}

export const driveComments = createDriveComments(googleBackendFor);
