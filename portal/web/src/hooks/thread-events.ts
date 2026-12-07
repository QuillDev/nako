/** Pure state reducers for live thread streaming events, tools, queued messages, and commands. */
import { removeQueued, upsertQueued } from "@/lib/portal-state"
import type { Live, QueuedMessage } from "@/lib/types"
import { type ActiveSession, emptyLive } from "./portal-route"

export function upsertLiveMessage(previous: Live | null, id: string, text: string): Live {
  const base = previous || emptyLive()
  const at = base.messages.findIndex(m => m.id === id)
  if (at < 0) return { ...base, messages: [...base.messages, { id, text, after: base.tools.length }] }
  const existing = base.messages[at]
  const next = [...base.messages]
  next[at] = { ...existing, text, after: existing.text === text ? existing.after : base.tools.length }
  return { ...base, messages: next }
}

export function upsertLiveTool(previous: Live | null, payload: Record<string, unknown>): Live {
  const tool = {
    id: String(payload.id || ""),
    name: String(payload.name || "tool"),
    context: String(payload.context || ""),
    state: payload.state === "running" ? "running" : payload.state === "failed" ? "failed" : "done",
  } as const
  const base = previous || emptyLive()
  const at = tool.id ? base.tools.findIndex(t => t.id === tool.id) : -1
  if (at < 0) return { ...base, tools: [...base.tools, tool] }
  const next = [...base.tools]
  next[at] = tool
  return { ...base, tools: next }
}

export function parseSyncedQueued(raw: unknown): QueuedMessage[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(q =>
    q && typeof q === "object" && "id" in q
      ? [{ id: String((q as Record<string, unknown>).id || ""), text: String((q as Record<string, unknown>).text || ""), timestamp: Number((q as Record<string, unknown>).timestamp || Date.now() / 1000) }]
      : [],
  )
}

export function promoteSteeredMessage(session: ActiveSession, mid: string, rowId: number | undefined): ActiveSession {
  const promoted = session.queued?.find(q => q.id === mid)
  const nextQueued = removeQueued(session.queued, mid)
  const messages =
    promoted && !(rowId !== undefined && session.messages.some(m => m.role === "user" && m.row_id === rowId))
      ? [...session.messages, { role: "user" as const, text: promoted.text, row_id: rowId ?? `steered-${mid}`, timestamp: promoted.timestamp, images: promoted.images, steered: true }]
      : session.messages
  return { ...session, queued: nextQueued, messages }
}

export function enqueueItem(session: ActiveSession, item: QueuedMessage): ActiveSession {
  return { ...session, running: true, queued: upsertQueued(session.queued, item) }
}
