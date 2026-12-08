/** Active thread state: LRU transcript cache, paging, optimistic sends, live streaming events, and commands. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ModelSelection } from "@/components/portal/model-picker"
import { api, dataUrlToFile, readSessionPage, sessionPath } from "@/lib/api"
import { d } from "@/lib/decode"
import { id as makeId } from "@/lib/id"
import { cachedLive, caughtUp, isCurrentRequest, type OutboxItem, pruneOutbox, reconcileSession, upsertQueued } from "@/lib/portal-state"
import type { CommandNote, Frame, Live, OpenSession, SessionRow, Status } from "@/lib/types"
import { type ActiveSession, type Attachment, type Cached, emptyLive, FRESH_MS, navigate, remember } from "./portal-route"
import { enqueueItem, parseSyncedQueued, promoteSteeredMessage, upsertLiveMessage, upsertLiveTool } from "./thread-events"

type UsePortalThreadOptions = {
  sessionsRef: React.RefObject<SessionRow[]>
  loadSessions: () => Promise<void>
  markSeen: (session: string) => void
  sendSocket: (payload: Record<string, unknown>) => void
  setError: (error: string) => void
  act: (fn: () => Promise<unknown>) => Promise<boolean>
}

function useThreadDelivery(
  currentRef: React.RefObject<ActiveSession | null>,
  bumpTurn: () => void,
  setCurrent: React.Dispatch<React.SetStateAction<ActiveSession | null>>,
  setLive: (update: Live | null | ((previous: Live | null) => Live | null)) => void,
  outboxRef: React.RefObject<OutboxItem[]>,
  updateOutbox: (update: (items: OutboxItem[]) => OutboxItem[]) => void,
  pendingFilesRef: React.RefObject<Map<string, Attachment[]>>,
  loadSessions: () => Promise<void>,
  setError: (error: string) => void,
) {
  const deliver = useCallback(
    async (session: string, clientId: string, text: string, attachments: Attachment[], images: string[]) => {
      const form = new FormData()
      form.set("text", text)
      form.set("id", clientId)
      for (const a of attachments) {
        const name = a.filename || "file"
        form.append("file", dataUrlToFile(a.url, name, a.mediaType), name)
      }
      try {
        const ack = await api<{ status?: string; id?: string; row_id?: number; timestamp?: number }>(sessionPath(session, "/messages"), { method: "POST", form })
        bumpTurn()
        pendingFilesRef.current.delete(clientId)
        if (ack.status === "stopped") {
          updateOutbox(items => items.filter(i => i.id !== clientId))
        } else if (ack.status === "queued") {
          const item = { id: ack.id || clientId, text, timestamp: ack.timestamp ?? Date.now() / 1000, ...(images.length ? { images } : {}) }
          updateOutbox(items => items.filter(i => i.id !== clientId))
          setCurrent(c => (c?.session === session ? { ...c, running: true, queued: upsertQueued(c.queued, item) } : c))
        } else {
          updateOutbox(items =>
            items.map(i => (i.id === clientId ? { ...i, delivery: "sent", row_id: ack.row_id, timestamp: ack.timestamp ?? i.timestamp } : i)),
          )
          setCurrent(c => (c?.session === session ? { ...c, running: true } : c))
          if (currentRef.current?.session === session) setLive(l => l || emptyLive())
        }
      } catch {
        updateOutbox(items => items.map(i => (i.id === clientId ? { ...i, delivery: "failed" } : i)))
      }
    },
    [bumpTurn, currentRef, pendingFilesRef, setCurrent, setLive, updateOutbox],
  )

  const send = useCallback(
    async (text: string, attachments: Attachment[], model?: ModelSelection) => {
      for (const a of attachments) {
        const name = a.filename || "file"
        if (!a.url.startsWith("data:")) throw new Error(`Couldn't read ${name}. Please attach it again.`)
      }
      setError("")
      const open = currentRef.current
      if (open) {
        const clientId = makeId()
        const images = attachments.filter(a => a.mediaType.startsWith("image/") && a.url.startsWith("data:")).map(a => a.url)
        if (attachments.length) pendingFilesRef.current.set(clientId, attachments)
        updateOutbox(items => [...items, { id: clientId, session: open.session, text, images, timestamp: Date.now() / 1000, delivery: "sending" }])
        void deliver(open.session, clientId, text, attachments, images)
        return
      }
      const form = new FormData()
      form.set("text", text)
      if (model) form.set("model", JSON.stringify(model))
      for (const a of attachments) {
        const name = a.filename || "file"
        form.append("file", dataUrlToFile(a.url, name, a.mediaType), name)
      }
      try {
        const created = d.object({ session: d.string(), confirmation: d.string().optional(), message: d.string().optional() }).parse(await api<unknown>("/api/sessions", { method: "POST", form }))
        if (created.confirmation) {
          if (!window.confirm(created.message)) throw new Error("Message not sent")
          const selected = d.object({ confirmation: d.string().optional() }).parse(await api<unknown>(sessionPath(created.session, "/model"), { method: "POST", body: { ...model, confirm: created.confirmation } }))
          if (selected.confirmation) throw new Error("Model selection changed. Pick it again before sending.")
          await api(sessionPath(created.session, "/messages"), { method: "POST", form })
        }
        await loadSessions()
        navigate(`#/c/${created.session}`)
      } catch (e) {
        setError((e as Error).message)
        throw e
      }
    },
    [currentRef, deliver, loadSessions, pendingFilesRef, setError, updateOutbox],
  )

  const resend = useCallback(
    (session: string, clientId: string) => {
      const item = outboxRef.current.find(i => i.session === session && i.id === clientId && i.delivery === "failed")
      if (!item) return
      const now = Date.now() / 1000
      updateOutbox(items => items.map(i => (i.id === clientId ? { ...i, delivery: "sending", timestamp: now } : i)))
      void deliver(session, clientId, item.text, pendingFilesRef.current.get(clientId) ?? [], item.images)
    },
    [deliver, outboxRef, pendingFilesRef, updateOutbox],
  )

  return { send, resend }
}

function useThreadCommand(
  currentRef: React.RefObject<ActiveSession | null>,
  bumpTurn: () => void,
  setCurrent: React.Dispatch<React.SetStateAction<ActiveSession | null>>,
  setLive: (update: Live | null | ((previous: Live | null) => Live | null)) => void,
  refresh: (session: string, opening?: boolean) => Promise<void>,
  setError: (error: string) => void,
) {
  const [notes, setNotes] = useState<CommandNote[]>([])

  const command = useCallback(
    async (text: string): Promise<string | undefined> => {
      const open = currentRef.current
      if (!open) {
        setError("Open a chat to run commands")
        return
      }
      setError("")
      const note = (body: string) => {
        const anchor = open.messages.findLastIndex(m => m.role !== "tool" && typeof m.row_id === "number")
        const row = open.messages[anchor]
        const afterRow = open.cursor === undefined ? undefined : row && row.role !== "tool" ? Number(row.row_id) : 0
        const at = afterRow === undefined ? open.start + open.messages.length : open.messages.length - anchor - 1
        setNotes(n => [...n, { session: open.session, afterRow, at, text: body, key: `note-${Date.now()}-${n.length}` }])
      }
      try {
        const done = await api<{ output?: string | null; prefill?: string; sent?: boolean }>(sessionPath(open.session, "/command"), { method: "POST", body: { text } })
        note(done.output ? `${text.trim()}\n${done.output}` : text.trim())
        if (done.sent) {
          setCurrent(c => (c?.session === open.session ? { ...c, running: true } : c))
          if (currentRef.current?.session === open.session) {
            bumpTurn()
            setLive(l => l || emptyLive())
            void refresh(open.session)
          }
        }
        return done.prefill
      } catch (e) {
        note(`${text.trim()}\n${(e as Error).message}`)
      }
    },
    [bumpTurn, currentRef, refresh, setCurrent, setError, setLive],
  )

  return { notes, command }
}

function useThreadFrameHandler(
  currentRef: React.RefObject<ActiveSession | null>,
  bumpTurn: () => void,
  outboxRef: React.RefObject<OutboxItem[]>,
  pendingFilesRef: React.RefObject<Map<string, Attachment[]>>,
  setCurrent: React.Dispatch<React.SetStateAction<ActiveSession | null>>,
  setLive: (update: Live | null | ((previous: Live | null) => Live | null)) => void,
  updateOutbox: (update: (items: OutboxItem[]) => OutboxItem[]) => void,
  refresh: (session: string, opening?: boolean) => Promise<void>,
  setError: (error: string) => void,
) {
  const applyEvent = useCallback((session: string, type: string, p: Record<string, unknown>) => {
    const handlers: Record<string, () => void> = {
      "message.start": () => {
        bumpTurn()
        setLive(emptyLive())
        setCurrent(c => c && { ...c, running: true })
      },
      "gateway.message": () => setLive(l => upsertLiveMessage(l, String(p.id || ""), String(p.text || ""))),
      tool: () => setLive(l => upsertLiveTool(l, p)),
      "message.queued": () => {
        const item = { id: String(p.id || ""), text: String(p.text || ""), timestamp: Number(p.timestamp || Date.now() / 1000) }
        if (!item.id) return
        bumpTurn()
        const existing = outboxRef.current.find(i => i.id === item.id)
        updateOutbox(items => items.filter(i => i.id !== item.id))
        pendingFilesRef.current.delete(item.id)
        setCurrent(c => c && enqueueItem(c, existing?.images.length ? { ...item, images: existing.images } : item))
      },
      "message.steered": () => {
        const mid = String(p.id || "")
        const rowId = typeof p.row_id === "number" ? p.row_id : undefined
        setCurrent(c => (c ? promoteSteeredMessage(c, mid, rowId) : c))
        void refresh(session)
      },
      "turn.synced": () => {
        bumpTurn()
        const syncedLive = p.live && typeof p.live === "object" ? (p.live as Live) : undefined
        setCurrent(c => c && { ...c, running: true, queued: parseSyncedQueued(p.queued) })
        setLive(l => caughtUp(l, syncedLive, l) ?? emptyLive())
      },
      "message.complete": () => {
        bumpTurn()
        setCurrent(c => c && { ...c, running: false, queued: [] })
        void refresh(session)
      },
      "session.title": () => {
        if (p.title) setCurrent(c => c && { ...c, title: String(p.title) })
      },
      error: () => setError(String(p.message || "something went wrong")),
    }
    handlers[type]?.()
  }, [bumpTurn, outboxRef, pendingFilesRef, refresh, setCurrent, setError, setLive, updateOutbox])

  return useCallback((frame: Extract<Frame, { kind: "request" | "request.closed" | "event" }>) => {
    const open = currentRef.current
    if (!open || frame.session !== open.session) return
    if (frame.kind === "request") {
      setCurrent(c => c && { ...c, requests: [...c.requests.filter(r => r.id !== frame.request.id), frame.request] })
      return
    }
    if (frame.kind === "request.closed") {
      setCurrent(c => c && { ...c, requests: c.requests.filter(r => r.id !== frame.id) })
      return
    }
    applyEvent(open.session, frame.type, frame.payload || {})
  }, [applyEvent, currentRef, setCurrent])
}

export function usePortalThread({
  sessionsRef, loadSessions, markSeen, sendSocket, setError, act,
}: UsePortalThreadOptions) {
  const [current, setCurrent] = useState<ActiveSession | null>(null)
  const [live, setLiveState] = useState<Live | null>(null)
  const liveRef = useRef<Live | null>(null)
  const setLive = useCallback((update: Live | null | ((previous: Live | null) => Live | null)) => {
    liveRef.current = typeof update === "function" ? update(liveRef.current) : update
    setLiveState(liveRef.current)
  }, [])
  const generation = useRef({ request: 0, turn: 0 })
  const bumpTurn = useCallback(() => { generation.current.turn += 1 }, [])
  const [outbox, setOutboxState] = useState<OutboxItem[]>([])
  const outboxRef = useRef<OutboxItem[]>([])
  const updateOutbox = useCallback((update: (items: OutboxItem[]) => OutboxItem[]) => {
    const next = update(outboxRef.current)
    outboxRef.current = next
    setOutboxState(next)
  }, [])
  const pendingFilesRef = useRef(new Map<string, Attachment[]>())
  const currentRef = useRef(current)
  useLayoutEffect(() => { currentRef.current = current }, [current])
  const cacheRef = useRef(new Map<string, Cached>())
  const inflightRef = useRef(new Map<string, Promise<OpenSession>>())

  const clearCaches = useCallback(() => {
    cacheRef.current = new Map()
    inflightRef.current = new Map()
  }, [])

  const read = useCallback((session: string, since?: number) => {
    const key = `${session}/${since ?? ""}`
    const pending = inflightRef.current.get(key)
    if (pending) return pending
    const inflight = inflightRef.current
    const reading = readSessionPage(session, since).finally(() => inflight.delete(key))
    inflightRef.current.set(key, reading)
    return reading
  }, [])

  const prefetch = useCallback((session: string) => {
    const cache = cacheRef.current
    const cached = cache.get(session)
    if (currentRef.current?.session === session || (cached && Date.now() - cached.at < FRESH_MS)) return
    const since = cached?.opened.refreshFrom
    read(session, since).then(page => {
      if (cache !== cacheRef.current || currentRef.current?.session === session || cache.get(session) !== cached) return undefined
      const opened = cached ? reconcileSession({ ...cached.opened, loading: false, loadingOlder: false }, page, since) : page
      return remember(cache, opened, Date.now())
    }, () => {})
  }, [read])

  const refresh = useCallback(async (session: string, opening = false) => {
    const ticket = { ...generation.current, request: ++generation.current.request }
    const startedLive = liveRef.current
    const valid = () => isCurrentRequest(ticket, generation.current) && currentRef.current?.session === session
    const open = currentRef.current
    const since = open?.session === session ? open.refreshFrom : undefined
    try {
      const opened = await (opening || open?.loading ? read(session, since) : readSessionPage(session, since))
      if (!valid()) return
      if (opened.moved_to) {
        location.replace(`#/c/${opened.moved_to}`)
        return
      }
      const base = currentRef.current!
      const merged = reconcileSession(base, opened, since)
      remember(cacheRef.current, merged, Date.now())
      setCurrent(c => c?.session === session && valid() ? { ...(c === base ? merged : reconcileSession(c, opened, since)), loadError: undefined } : c)
      updateOutbox(items => {
        const own = items.filter(i => i.session === session)
        if (!own.length) return items
        const kept = new Set(pruneOutbox(own, merged.messages, merged.queued).map(i => i.id))
        return items.filter(i => i.session !== session || kept.has(i.id))
      })
      setLive(l => opened.running ? caughtUp(l, opened.live, startedLive) : null)
      markSeen(session)
    } catch (e) {
      if (valid()) {
        if (open?.loading) setCurrent(c => c?.session === session ? { ...c, loadError: (e as Error).message } : c)
        else setError((e as Error).message)
      }
    }
  }, [markSeen, read, setError, setLive, updateOutbox])

  const loadOlder = useCallback(async () => {
    const open = currentRef.current
    if (!open || open.loading || open.loadingOlder || (open.cursor ?? open.start) === 0) return
    const { session, start, cursor } = open
    setCurrent(c => (c?.session === session ? { ...c, loadingOlder: true } : c))
    try {
      const older = await api<OpenSession>(sessionPath(session, `?paging=row&before=${cursor ?? start}`))
      setCurrent(c => (c?.session === session && c.start === start && c.cursor === cursor ? { ...c, cursor: older.cursor, start: older.start, messages: [...older.messages, ...c.messages], loadingOlder: false } : c))
    } catch (e) {
      setCurrent(c => (c?.session === session ? { ...c, loadingOlder: false } : c))
      setError((e as Error).message)
    }
  }, [setError])

  const applyStatusToThread = useCallback((session: string, status: Status | null) => {
    const cached = cacheRef.current.get(session)
    if (cached) {
      cached.at = 0
      cached.opened = { ...cached.opened, status, running: status === "working" || status === "needs you" }
    }
    const open = currentRef.current
    if (open?.session !== session) return
    if (status === "working" && !open.running) {
      bumpTurn()
      setCurrent(c => (c?.session === session ? { ...c, running: true, status } : c))
      setLive(l => l || emptyLive())
    } else if ((status === "done" || status === "failed" || status === null) && open.running) {
      bumpTurn()
      setCurrent(c => (c?.session === session ? { ...c, running: false, queued: [], status } : c))
      void refresh(session)
    }
  }, [bumpTurn, refresh, setLive])

  const handleSessionMoved = useCallback((from: string, to: string) => {
    const open = currentRef.current
    if (open?.session !== from) return
    const moved = { ...open, session: to, refreshFrom: undefined }
    currentRef.current = moved
    setCurrent(moved)
    updateOutbox(items => items.map(i => (i.session === from ? { ...i, session: to } : i)))
    sendSocket({ watch: to })
    location.replace(`#/c/${to}`)
    void loadSessions()
    void refresh(to)
  }, [loadSessions, refresh, sendSocket, updateOutbox])

  const handleThreadFrame = useThreadFrameHandler(
    currentRef, bumpTurn, outboxRef, pendingFilesRef, setCurrent, setLive, updateOutbox, refresh, setError,
  )
  const { send, resend } = useThreadDelivery(
    currentRef, bumpTurn, setCurrent, setLive, outboxRef, updateOutbox, pendingFilesRef, loadSessions, setError,
  )
  const { notes, command } = useThreadCommand(currentRef, bumpTurn, setCurrent, setLive, refresh, setError)

  const syncRoute = useCallback((routedSession: string | null) => {
    setError("")
    if (!routedSession) {
      bumpTurn()
      currentRef.current = null
      setCurrent(null)
      setLive(null)
      sendSocket({ watch: null })
      return
    }
    if (currentRef.current?.session === routedSession) return
    const title = sessionsRef.current.find(s => s.id === routedSession)?.title || ""
    const cached = cacheRef.current.get(routedSession)
    bumpTurn()
    const opened = cached
      ? { ...cached.opened, title: cached.opened.title || title, loading: false, loadingOlder: false }
      : { session: routedSession, title, messages: [], start: 0, requests: [], running: false, loading: true, loadingOlder: false }
    currentRef.current = opened
    setCurrent(opened)
    setLive(cached ? cachedLive(cached.opened) : null)
    sendSocket({ watch: routedSession })
    if (!(cached && Date.now() - cached.at < FRESH_MS)) void refresh(routedSession, true)
  }, [bumpTurn, refresh, sendSocket, sessionsRef, setError, setLive])

  const stop = useCallback(() => act(() => api(sessionPath(currentRef.current!.session, "/stop"), { method: "POST" })), [act])
  const answer = useCallback((id: string, result: unknown) => act(async () => {
    await api(`/api/requests/${encodeURIComponent(id)}`, { method: "POST", body: { result } })
    setCurrent(c => c && { ...c, requests: c.requests.filter(r => r.id !== id) })
  }), [act])
  const onSessionRenamed = useCallback((session: string, title: string) => setCurrent(c => (c && c.session === session ? { ...c, title } : c)), [])
  const onSessionsArchived = useCallback((ids: readonly string[]) => {
    for (const id of ids) cacheRef.current.delete(id)
    if (currentRef.current && ids.includes(currentRef.current.session)) navigate("#/")
  }, [])
  const markDisconnected = useCallback(() => setCurrent(c => (c?.running ? { ...c, running: false } : c)), [])

  useEffect(() => {
    if (!current || current.loading) return
    const { loading: _loading, loadingOlder: _older, ...opened } = current
    remember(cacheRef.current, { ...opened, live: live ?? undefined }, cacheRef.current.get(current.session)?.at ?? 0)
  }, [current, live])

  return {
    current, currentRef, live, outbox, notes,
    refresh, loadOlder, prefetch, send, resend, stop, answer, command,
    clearCaches, syncRoute, applyStatusToThread, handleSessionMoved, handleThreadFrame,
    onSessionRenamed, onSessionsArchived, markDisconnected,
  }
}
