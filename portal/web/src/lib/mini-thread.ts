import { pollingCache, pollVisible } from "./polling-cache"
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import type { Note } from "@/components/portal/transcript"
import type { Attachment } from "@/hooks/use-portal"
import { api, messageForm, sessionPath } from "@/lib/api"
import type { HistoryMessage, Live, OpenSession } from "@/lib/types"

type CacheEntry = {
  messages: HistoryMessage[]
  running: boolean
  live: Live | null
  loaded: boolean
  error: string
}

type PreviewTurn = {
  message: HistoryMessage
  note: string
}

const EMPTY: CacheEntry = { messages: [], running: false, live: null, loaded: false, error: "" }
const EMPTY_PREVIEW: PreviewTurn[] = []
const previewTurns = new Map<string, PreviewTurn[]>()
const cache = pollingCache(EMPTY, async id => {
  const opened = await api<OpenSession>(sessionPath(id))
  return { messages: opened.messages ?? [], running: Boolean(opened.running), live: opened.live ?? null, loaded: true, error: "" }
}, (previous, error) => ({ ...previous, loaded: true, error: error.message }))
export const loadMiniThread = cache.load

export function appendPreviewMessage(
  sessionId: string,
  text: string,
  threadTitle: string,
  attachments: Attachment[] = [],
) {
  const prev = previewTurns.get(sessionId) ?? []
  const images = attachments
    .filter(f => f.mediaType.startsWith("image/") && f.url.startsWith("data:"))
    .map(f => f.url)
  const message: HistoryMessage = {
    role: "user",
    text,
    row_id: `preview-${Date.now()}-${prev.length}`,
    images: images.length ? images : undefined,
  }
  previewTurns.set(sessionId, [
    ...prev,
    { message, note: `Preview only · would send to ${threadTitle}` },
  ])
  cache.emit()
}

export async function sendMiniMessage(sessionId: string, text: string, attachments: Attachment[] = []) {
  const form = messageForm(text, attachments, "attachment")
  await api(sessionPath(sessionId, "/messages"), { method: "POST", form })
  await loadMiniThread(sessionId)
}

const MINI_POLL_MS = 3_000

export function useMiniThread(
  sessionId: string | null,
  options: { active?: boolean; syncKey?: string } = {},
) {
  const { active = false, syncKey = "" } = options
  const entry = useSyncExternalStore(
    cache.subscribe,
    () => cache.get(sessionId),
  )
  const local = useSyncExternalStore(
    cache.subscribe,
    () => (sessionId ? previewTurns.get(sessionId) ?? EMPTY_PREVIEW : EMPTY_PREVIEW),
  )
  const reload = useCallback(() => {
    if (sessionId) void loadMiniThread(sessionId)
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) return
    // A changed socket sync key invalidates the cached view even when its id stays the same.
    if (syncKey.length >= 0) void loadMiniThread(sessionId)
  }, [sessionId, syncKey])

  const polling = Boolean(sessionId && (active || entry.running))
  useEffect(() => {
    if (!sessionId || !polling) return
    const stop = pollVisible(reload, MINI_POLL_MS)
    return () => {
      stop()
      void loadMiniThread(sessionId)
    }
  }, [sessionId, polling, reload])

  const messages = useMemo(
    () => (local.length > 0 ? [...entry.messages, ...local.map(t => t.message)] : entry.messages),
    [entry.messages, local],
  )
  const notes = useMemo<Note[]>(
    () =>
      local.map((t, i) => ({
        at: entry.messages.length + i + 1,
        text: t.note,
        key: `preview-note-${t.message.role === "user" ? t.message.row_id : i}`,
      })),
    [entry.messages.length, local],
  )

  return {
    messages,
    notes,
    running: entry.running,
    live: entry.live,
    loading: Boolean(sessionId) && !entry.loaded,
    error: entry.error,
    reload,
  }
}
