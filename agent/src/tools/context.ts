/** search_context: one search over everything Nako keeps locally (chats, Slack, Discord, GitHub, cached docs), read through one row shape. */
import { existsSync } from "node:fs";
import { z } from "zod";
import type { AccessStore } from "../db/access.ts";
import type { SessionStore } from "../db/sessions.ts";
import type { ToolContext } from "../providers/types.ts";
import type { ContextJob, ContextReply } from "./context-worker.ts";
import { docIndexPath, resolveDocStoreRoot } from "../docs/index-reader.ts";
import { logDocOutcome, readDoc } from "./docs.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const TIMEOUT_MS = 30_000;

export const CONTEXT_CHANNELS = ["chat", "slack", "discord", "github", "doc"] as const;
export type ContextChannel = (typeof CONTEXT_CHANNELS)[number];

const DESCRIPTION = `Search everything you keep locally in one place: your chats in every app, all Slack and Discord traffic (including messages you never answered), pull requests on GitHub (opened, commented on, reviewed, merged), and cached Google Drive and ERP context docs. Use it before answering about earlier work, a decision, a person, a doc or anything someone said.
Every source reads as the same row: channel (chat, slack, discord, github, doc), at (unix seconds, UTC), who (sender, 'nako' for you, or a doc's last editor), place (chat title, #channel, repo or doc name), place_id (session id, channel id, repo or doc id), thread (Slack/Discord thread ts, PR number, or the doc section), text, link (session:<id>, slack:<channel>/<ts>, or the GitHub or doc URL), id, detail (chat app, event kind, or doc type and folder).
- query: plain words, searched across every channel at once and returned as one ranked list. "quoted phrase" matches exactly; uppercase OR/AND/NOT are operators. Narrow with channels, after and before (ISO dates).
- sql: one read-only SQLite query over the view \`context\` (the columns above) for anything freeform: filters by person, place or time, LIKE, GROUP BY. With a query, the ranked matches are also in table \`hits\` (rank plus the same columns, snippet instead of text). Per-source views context_chat, context_event and context_doc add rid, the row id in messages_fts, the event log or docs.chunks_fts. The raw tables (sessions, messages, platform_events, docs.docs, docs.chunks) stay readable for anything the view leaves out.
- doc_id: read one cached doc in full. log_outcome (hit or miss) with doc_id records whether a doc search found the right doc.
Not here: Gmail, Calendar, GitHub code and CI, GitHub from before logging began, and live data; search those with their own tools.`;

/** Who asked: the owner reads every chat and the docs; anyone else only the chats they opened or wrote in. */
async function readerOf(ctx: ToolContext, sessions: SessionStore, access: AccessStore): Promise<{ all: true } | { all: false; userId: string | null }> {
  if (ctx.platform === "portal" || ctx.platform === "cron" || ctx.platform === undefined) return { all: true };
  const session = await sessions.getSession(ctx.sessionId);
  if (ctx.platform === "discord") {
    const owners = await access.get(ctx.profileName, "discord-owners");
    const userId = session?.user_id ?? null;
    return owners.length === 0 || (userId !== null && owners.includes(userId)) ? { all: true } : { all: false, userId };
  }
  const last = (await sessions.getMessages(ctx.sessionId, { activeOnly: true })).findLast((m) => m.role === "user" && m.sender_type === "user");
  const userId = last?.sender_id ?? session?.user_id ?? null;
  if (ctx.platform === "slack" && userId && (await access.get(ctx.profileName, "slack-admins")).includes(userId)) return { all: true };
  return { all: false, userId };
}

function run(job: ContextJob): Promise<ContextReply> {
  const worker = new Worker(new URL("./context-worker.ts", import.meta.url).href);
  return new Promise<ContextReply>((resolve) => {
    const timer = setTimeout(() => resolve({ error: `The search ran past ${TIMEOUT_MS / 1000}s and was stopped; narrow it` }), TIMEOUT_MS);
    worker.addEventListener("message", (event: MessageEvent<ContextReply>) => {
      clearTimeout(timer);
      resolve(event.data);
    });
    worker.addEventListener("error", (event) => {
      clearTimeout(timer);
      resolve({ error: event.message });
    });
    worker.postMessage(job, []);
  }).finally(() => worker.terminate());
}

function seconds(value: string | undefined): number | undefined | null {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms / 1000;
}

export type ContextDeps = {
  profileHome: string;
  env?: Record<string, string | undefined>;
  /** The SQLite file chats are kept in; without it only docs are searched. */
  path?: string;
  sessions?: SessionStore;
  access?: AccessStore;
};

type DocArgs = { doc_id?: string; log_outcome?: "hit" | "miss"; query?: string; how_found?: string; notes?: string; limit: number };

/** Reading one cached doc in full, or recording whether a doc search found the right one. */
function docAction(deps: ContextDeps, args: DocArgs) {
  if (!args.doc_id) return { error: "doc_id is required with log_outcome" };
  if (!args.log_outcome) return readDoc(deps, args.doc_id, args.limit);
  return logDocOutcome(deps, { outcome: args.log_outcome, doc_id: args.doc_id, query: args.query, how_found: args.how_found, notes: args.notes });
}

export function createContextTools(deps: ContextDeps): RegisteredTool[] {
  return [
    defineTool({
      name: "search_context",
      description: DESCRIPTION,
      parameters: z.object({
        query: z.string().optional(),
        channels: z.array(z.enum(CONTEXT_CHANNELS)).min(1).default([...CONTEXT_CHANNELS]),
        after: z.string().optional(),
        before: z.string().optional(),
        sql: z.string().optional(),
        params: z.array(z.union([z.string(), z.number(), z.null()])).default([]),
        limit: z.number().int().min(1).max(500).default(30),
        max_cell: z.number().int().min(200).max(50_000).default(4_000),
        doc_id: z.string().optional(),
        log_outcome: z.enum(["hit", "miss"]).optional(),
        how_found: z.string().optional(),
        notes: z.string().optional(),
      }),
      execute: async (args, ctx) => {
        const reader = deps.sessions && deps.access ? await readerOf(ctx, deps.sessions, deps.access) : { all: true as const };
        if (!reader.all && !reader.userId) return { error: "search isn't available in this chat" };
        const searching = Boolean(args.query?.trim() || args.sql);
        if (args.log_outcome || (args.doc_id && !searching)) return reader.all ? docAction(deps, args) : { error: "docs are only searchable by the owner" };
        if (!searching) return { error: "Pass a query, sql, or a doc_id to read." };
        const after = seconds(args.after);
        const before = seconds(args.before);
        if (after === null || before === null) return { error: "after and before take ISO dates, like 2026-11-01" };

        const docsPath = docIndexPath(resolveDocStoreRoot(deps.profileHome, deps.env));
        const reply = await run({
          path: deps.path,
          profile: ctx.profileName,
          docsPath: reader.all && existsSync(docsPath) ? docsPath : undefined,
          ...(reader.all ? {} : { onlyUser: reader.userId! }),
          query: args.query,
          channels: args.channels,
          after,
          before,
          sql: args.sql,
          params: args.params,
          limit: args.limit,
          maxCell: args.max_cell,
        });
        if ("error" in reply) return reply;
        return { ...reply, ...(reader.all ? {} : { scope: "only chats you opened or wrote in; no docs" }) };
      },
    }),
    defineTool({
      name: "thread_handoff",
      description:
        "Move this chat to a fresh thread: after this round you write a handoff note, and the work continues in a new thread that starts from it and links back here. Use when the work turns to a new task or the thread is long; it also happens on its own when context fills up.",
      parameters: z.object({ goal: z.string().default("") }),
      execute: async ({ goal }) => ({ ok: true, next: "write the handoff note", ...(goal ? { goal } : {}) }),
    }),
  ];
}
