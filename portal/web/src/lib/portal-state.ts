import type { HistoryMessage, Live, OpenSession, QueuedMessage } from "./types"

export type OutboxItem = {
  id: string
  session: string
  text: string
  images: string[]
  timestamp: number
  delivery: "sending" | "failed" | "sent"
  row_id?: number
}

export type RequestGeneration = { request: number; turn: number }
export const isCurrentRequest = (started: RequestGeneration, latest: RequestGeneration) =>
  started.request === latest.request && started.turn === latest.turn

function sameValue(x: unknown, y: unknown): boolean {
  if (x === y) return true
  if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => v === y[i])
  if (x && y && typeof x === "object" && typeof y === "object" && !Array.isArray(x) && !Array.isArray(y)) {
    const ax = x as Record<string, unknown>
    const ay = y as Record<string, unknown>
    const keys = Object.keys(ax)
    return keys.length === Object.keys(ay).length && keys.every(k => ax[k] === ay[k])
  }
  return false
}

function sameMessage(a: HistoryMessage, b: HistoryMessage) {
  if (a === b) return true
  const keys = Object.keys(a) as (keyof HistoryMessage)[]
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(k => sameValue(a[k], b[k]))
}

export function reuse(shown: HistoryMessage[], fresh: HistoryMessage[]) {
  let changed = shown.length !== fresh.length
  const out = fresh.map((m, i) => {
    const old = shown[i]
    if (old && sameMessage(old, m)) return old
    changed = true
    return m
  })
  return changed ? out : shown
}

// Only entries replaced by a live event *after* the request began override HTTP.
// Socket reducers retain entry identity when an entry hasn't received an event.
export function caughtUp(live: Live | null, seen: Live | undefined, started: Live | null): Live | null {
  const merge = <T extends { id: string }>(server: T[], current: T[], before: T[]) => {
    const updates = current.filter(item => !before.includes(item))
    return [...server.filter(item => !updates.some(update => update.id && update.id === item.id)), ...updates]
  }
  const messages = merge(seen?.messages ?? [], live?.messages ?? [], started?.messages ?? [])
  const tools = merge(seen?.tools ?? [], live?.tools ?? [], started?.tools ?? [])
  return seen || messages.length || tools.length ? { messages, tools } : null
}

export function reconcileSession<T extends OpenSession & { loading: boolean; loadingOlder: boolean }>(current: T, opened: OpenSession, requestedCursor?: number): T {
  const prepend = requestedCursor !== undefined && current.cursor !== undefined && current.cursor < requestedCursor
    ? current.messages.findIndex(m => m.role !== "tool" && m.row_id === requestedCursor) : 0
  const kept = opened.cursor !== undefined ? current.messages.slice(0, Math.max(0, prepend)) : !current.loading && current.start < opened.start ? current.messages.slice(0, opened.start - current.start) : []
  const start = opened.cursor !== undefined ? 0 : opened.start - kept.length
  const messages = current.loading ? opened.messages : current.start === start ? reuse(current.messages, [...kept, ...opened.messages]) : [...kept, ...opened.messages]
  const previews = new Map((current.queued ?? []).filter(q => q.images?.length).map(q => [q.id, q.images]))
  const queued = (opened.queued ?? []).map(q => {
    const images = previews.get(q.id)
    return !q.images?.length && images ? { id: q.id, text: q.text, timestamp: q.timestamp, images } : q
  })
  return { ...current, ...opened, cursor: prepend > 0 ? current.cursor : opened.cursor, start, messages, queued, loading: false, loadingOlder: current.loadingOlder }
}

export function upsertQueued(queued: QueuedMessage[] | undefined, item: QueuedMessage): QueuedMessage[] {
  const list = queued ?? []
  const at = list.findIndex(q => q.id === item.id)
  if (at < 0) return [...list, item]
  const existing = list[at]
  const merged = !item.images?.length && existing.images?.length ? { ...item, images: existing.images } : item
  return list.map((q, i) => (i === at ? merged : q))
}

export function removeQueued(queued: QueuedMessage[] | undefined, id: string): QueuedMessage[] {
  return (queued ?? []).filter(q => q.id !== id)
}

/** The first saved row the loaded history holds; a sent message saved before it is off the loaded page, not missing. */
function firstRowId(messages: HistoryMessage[]): number | undefined {
  for (const m of messages) if (m.role !== "tool" && typeof m.row_id === "number") return m.row_id
  return undefined
}

export function pruneOutbox(items: OutboxItem[], messages: HistoryMessage[], queued: QueuedMessage[] = []): OutboxItem[] {
  const queuedIds = new Set(queued.map(q => q.id))
  const savedRowIds = new Set(messages.flatMap(m => (m.role === "user" && m.row_id !== undefined ? [m.row_id] : [])))
  const first = firstRowId(messages)
  const recentUsers = messages.filter(m => m.role === "user").slice(-10)
  return items.filter(item => {
    if (queuedIds.has(item.id)) return false
    if (item.delivery === "sending" || item.delivery === "failed") return true
    if (item.row_id !== undefined) return !savedRowIds.has(item.row_id) && (first === undefined || item.row_id > first)
    const trimmed = item.text.trim()
    return !recentUsers.some(m => m.text.trim() === trimmed && (m.timestamp === undefined || m.timestamp >= item.timestamp - 5))
  })
}

export function mergeHistoryWithSent(messages: HistoryMessage[], outbox: OutboxItem[]): HistoryMessage[] {
  const sent = outbox.filter(item => item.delivery === "sent")
  if (!sent.length) return messages
  const savedRowIds = new Set(messages.flatMap(m => (m.role === "user" && m.row_id !== undefined ? [m.row_id] : [])))
  const first = firstRowId(messages)
  const extra: HistoryMessage[] = []
  for (const item of sent) {
    if (item.row_id !== undefined && (savedRowIds.has(item.row_id) || (first !== undefined && item.row_id < first))) continue
    extra.push({
      role: "user",
      text: item.text,
      row_id: item.row_id ?? item.id,
      timestamp: item.timestamp,
      images: item.images.length ? item.images : undefined,
    })
  }
  return extra.length ? [...messages, ...extra] : messages
}

export function pendingMessages(queued: QueuedMessage[] | undefined, outbox: OutboxItem[]): HistoryMessage[] {
  const out: HistoryMessage[] = []
  const seen = new Set<string>()
  for (const q of queued ?? []) {
    seen.add(q.id)
    out.push({
      role: "user",
      text: q.text,
      row_id: q.id,
      client_id: q.id,
      timestamp: q.timestamp,
      images: q.images?.length ? q.images : undefined,
      delivery: "queued",
    })
  }
  for (const item of outbox) {
    if (item.delivery !== "sending" && item.delivery !== "failed") continue
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push({
      role: "user",
      text: item.text,
      row_id: item.id,
      client_id: item.id,
      timestamp: item.timestamp,
      images: item.images.length ? item.images : undefined,
      delivery: item.delivery,
    })
  }
  return out
}

export const cachedLive = (opened: OpenSession) => opened.running ? opened.live ?? null : null

export function appendPage<T extends { id: string }>(rows: T[], page: T[]): T[] {
  const have = new Set(rows.map(row => row.id))
  return [...rows, ...page.filter(row => !have.has(row.id))]
}
