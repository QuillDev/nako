/** Read-only SQL over Nako's own event log: every chat, message and tool call she has kept. */
import { z } from "zod";
import type { AccessStore } from "../db/access.ts";
import type { SessionStore } from "../db/sessions.ts";
import type { ToolContext } from "../providers/types.ts";
import type { HistoryJob, HistoryReply } from "./history-worker.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const TIMEOUT_MS = 30_000;

const DESCRIPTION = `Run one read-only SQLite query over everything you've kept: your chats in every app, and all Slack and Discord traffic. Use it whenever past work, a decision, a person or a thread might matter. Tables:
sessions(id, source, user_id, chat_id, title, started_at, ended_at, end_reason, parent_session_id, archived, profile_name, ...): one row per chat thread. source is portal, slack, discord, cron, ...; a Slack chat_id is "channel" or "channel:thread_ts".
messages(id, session_id, role, content, tool_name, tool_calls, timestamp, sender_type, sender_id, display_kind, active, compacted, ...): every turn, tool call and tool result in those chats.
messages_fts(content): full-text index over messages; JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH 'word1 word2'.
platform_events(id, at, platform, kind, channel, message_id, thread_id, user_id, user_name, text, detail, reason, target_id, session_id, raw, ...): the raw Slack/Discord log, including messages you never answered. kind is message, sent, edited, deleted, reaction_added, decision (why you answered or stayed quiet, in detail/reason). Search it with text LIKE '%...%'; skip raw unless you need it.
Times are unix seconds (UTC). Rows a summary replaced keep compacted = 1 and are still here in full. A handed-off chat names the one it came from in parent_session_id.
Filter by time, chat or text first and select only the columns you need. Cells over max_cell chars are cut in the middle.`;

/** Who asked: the owner reads every chat; anyone else only the chats they opened or wrote in. */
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

function run(job: HistoryJob): Promise<HistoryReply> {
  const worker = new Worker(new URL("./history-worker.ts", import.meta.url).href);
  return new Promise<HistoryReply>((resolve) => {
    const timer = setTimeout(() => resolve({ error: `The query ran past ${TIMEOUT_MS / 1000}s and was stopped; narrow it` }), TIMEOUT_MS);
    worker.addEventListener("message", (event: MessageEvent<HistoryReply>) => {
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

export function createHistoryTools(deps: { path: string; sessions: SessionStore; access: AccessStore }): RegisteredTool[] {
  return [
    defineTool({
      name: "thread_handoff",
      description:
        "Move this chat to a fresh thread: after this round you write a handoff note, and the work continues in a new thread that starts from it and links back here. Use when the work turns to a new task or the thread is long; it also happens on its own when context fills up.",
      parameters: z.object({ goal: z.string().default("") }),
      execute: async ({ goal }) => ({ ok: true, next: "write the handoff note", ...(goal ? { goal } : {}) }),
    }),
    defineTool({
      name: "history_query",
      description: DESCRIPTION,
      parameters: z.object({
        sql: z.string().min(1),
        params: z.array(z.union([z.string(), z.number(), z.null()])).default([]),
        limit: z.number().int().min(1).max(500).default(100),
        max_cell: z.number().int().min(200).max(50_000).default(4_000),
      }),
      execute: async ({ sql, params, limit, max_cell }, ctx) => {
        const reader = await readerOf(ctx, deps.sessions, deps.access);
        if (!reader.all && !reader.userId) return { error: "history isn't available in this chat" };
        const reply = await run({ path: deps.path, query: sql, params, limit, maxCell: max_cell, ...(reader.all ? {} : { onlyUser: reader.userId! }) });
        if ("error" in reply) return reply;
        return { ...reply, ...(reader.all ? {} : { scope: "only chats you opened or wrote in" }) };
      },
    }),
  ];
}
