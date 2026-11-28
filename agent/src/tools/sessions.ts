import { z } from "zod";
import type { SessionStore } from "../db/sessions.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

export function createSessionTools(store: SessionStore): RegisteredTool[] {
  return [
    defineTool({
      name: "session_search",
      description:
        "Search past conversations by full-text query, or read one conversation's messages by session_id (paged with offset/limit).",
      parameters: z.object({
        query: z.string().optional(),
        session_id: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        include_archived: z.boolean().default(true),
      }),
      execute: async ({ query, session_id, limit, offset, include_archived }) => {
        if (session_id) {
          const session = await store.getSession(session_id);
          if (!session) return { error: `No session ${session_id}` };
          const messages = await store.getMessages(session_id, { activeOnly: false });
          const page = messages.slice(offset, offset + limit);
          return {
            session: { id: session.id, title: session.title, source: session.source, started_at: session.started_at },
            total: messages.length,
            messages: page.map((m) => ({
              id: m.id,
              role: m.role,
              content: m.content,
              tool_name: m.tool_name,
              timestamp: m.timestamp,
            })),
            ...(offset + limit < messages.length ? { next_offset: offset + limit } : {}),
          };
        }
        if (!query?.trim()) return { error: "Pass a query to search, or a session_id to read" };
        const hits = await store.searchMessages(query, { limit, includeArchived: include_archived });
        return {
          results: hits.map((h) => ({
            session_id: h.sessionId,
            title: h.title,
            source: h.source,
            archived: h.archived,
            role: h.role,
            snippet: h.snippet,
            timestamp: h.timestamp,
          })),
        };
      },
    }),
  ];
}
