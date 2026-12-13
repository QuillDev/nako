/** Brings Google Drive comments to Nako: each file has a home thread, and Nako's replies show in the inbox. */
import { z } from "zod";
import { defineModule, googleBackendFor } from "../api.ts";
import { watchShares } from "./changes.ts";
import { listen } from "./events.ts";
import { commentTools } from "./tools.ts";
import { checkFiles, type CommentSource, resumeDeliveries, seedChanges, watchFile, WatchedFiles } from "./watch.ts";

const Settings = z.object({
  agent_name: z.string().trim().transform((s) => s.replace(/^@/, "").trim())
    .pipe(z.string().min(1).max(40).regex(/^[^@\r\n\u2028\u2029]+$/)).default("nako").meta({ label: "Agent name for mentions across Drive", kind: "text" }),
  events_topic: z.string().trim().regex(/^$|^projects\/[a-z0-9-]+\/topics\/[a-zA-Z][a-zA-Z0-9._~-]{2,254}$/).default("").meta({ label: "Dedicated Pub/Sub topic (projects/…/topics/…)", kind: "text" }),
  changes_url: z.string().trim().pipe(z.union([z.literal(""), z.url({ protocol: /^https$/ })])).default("").meta({ label: "Drive changes webhook (HTTPS, optional)", kind: "text" }),
  interval_seconds: z.number().min(30).default(120).meta({ label: "Backup check every (seconds)", kind: "number" }),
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
      const name = ctx.settings.agent_name.toLowerCase();
      if (await ctx.store.get("listeningFor") !== name) {
        await ctx.store.set("listeningSince", Date.now());
        await ctx.store.set("listeningFor", name);
      }
      const events = ctx.settings.events_topic ? listen(ctx, source, ctx.settings.events_topic) : null;
      const seeded = seedChanges(ctx, source).catch((error) => console.error("comment watch: couldn't start change feeds", error));
      void resumeDeliveries(ctx).catch((error) => console.error("comment watch: resuming deliveries failed", error));
      const changed = events?.changed ?? (() => {});
      const stopShares = ctx.settings.changes_url ? watchShares(ctx, source, ctx.settings.changes_url, seeded,
        () => checkFiles(ctx, source, undefined, { changed, userOnly: true })) : null;
      ctx.every(ctx.settings.interval_seconds * 1000, () => checkFiles(ctx, source, undefined, { changed }));
      return { stop: () => { stopShares?.(); events?.stop(); } };
    },
  });
}

export const driveComments = createDriveComments(googleBackendFor);
