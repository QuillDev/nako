// Portal state: the signed-in user, the chat list, the open chat and its live turn.
// Transcripts are never stored here; every open reads Hermes's own history.
import { useCallback, useEffect, useRef, useState } from "react"
import type { ModelSelection } from "@/components/portal/model-picker"
import { d } from "@/lib/decode"
import { api, dataUrlToFile, readSessionPage, sessionPath, whenOriginMoved, whenSignedOut } from "@/lib/api"
import { desktopApp } from "@/lib/desktop-window"
import { id as makeId } from "@/lib/id"
import { reloadMcp } from "@/lib/mcp"
import { reloadProviders } from "@/lib/providers"
import { reloadVoice } from "@/lib/voice"
import { reloadSecrets } from "@/lib/secrets"
import { clearMiniThreads } from "@/lib/mini-thread"
import { cachedLive, caughtUp, isCurrentRequest, type OutboxItem, pruneOutbox, reconcileSession, removeQueued, upsertQueued } from "@/lib/portal-state"
import { rememberGroups, rememberTitles } from "@/lib/session-refs"
import { type Backends, ChatGroup, type Command, type CommandNote, type Frame, type GroupColor, type Live, type Me, type OpenSession, type SessionRow, type Status } from "@/lib/types"

/** Whether this page is on screen and focused, i.e. you'd see a reply land without an alert. */
const looking = () => document.visibilityState === "visible" && document.hasFocus()

export type Route =
  | { view: "list" }
  | { view: "new" }
  | { view: "settings"; page: string | null; fromChat?: string }
  | { view: "docs"; docId: string | null; tab: string | null }
  | { view: "chat"; session: string }
  | { view: "desktop"; query: string }

export type Attachment = { url: string; filename?: string; mediaType: string }

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function parseRoute(hash: string): Route {
  const chat = hash.match(/^#\/c\/([\w.-]+)/)
  if (chat) return { view: "chat", session: chat[1] }
  if (hash === "#/new") return { view: "new" }
  const settings = hash.match(/^#\/settings(?:\/([\w-]+))?$/)
  if (settings) return { view: "settings", page: settings[1] === "gateway-log" ? "logs" : (settings[1] ?? null) }
  // Environments had its own page before it moved into Settings.
  if (hash === "#/environments") return { view: "settings", page: "environments" }
  const docs = hash.match(/^#\/docs(?:\/([^?]+))?(?:\?(.*))?$/)
  if (docs) {
    const docId = docs[1] ? safeDecode(docs[1]) : null
    const tab = docs[2] ? new URLSearchParams(docs[2]).get("tab") : null
    return { view: "docs", docId, tab }
  }
  if (hash.startsWith("#/desktop?")) return { view: "desktop", query: hash.slice("#/desktop?".length) }
  return { view: "list" }
}

export function navigate(hash: string) {
  if (location.hash !== hash) location.hash = hash
}

/** The canonical origin when this page was loaded on a stale/moved domain, else null. */
export function movedOrigin(origin?: string | null): string | null {
  if (!origin) return null
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.origin !== location.origin ? parsed.origin : null
  } catch {
    return null
  }
}

const isDesktopShell = () => /NakoDesktop\//.test(navigator.userAgent)
const isAndroidShell = () => /NakoAndroid\//.test(navigator.userAgent)

function followMovedOrigin(moved: string) {
  if (isDesktopShell()) {
    void desktopApp()?.invoke("switch_origin").catch(() => {})
  } else if (!isAndroidShell()) {
    location.replace(`${moved}${location.pathname}${location.search}${location.hash}`)
  }
}

const emptyLive = (): Live => ({ messages: [], tools: [] })

// Chats opened or hovered lately, kept so going back to one shows it at once while it rereads.
const CACHED_CHATS = 24
// A prefetch this fresh opens the chat without reading it again.
const FRESH_MS = 3000

type Cached = { opened: OpenSession; at: number }

function applyStatusToRow(row: SessionRow, status: Status | null, finished: boolean): SessionRow {
  const group_status = row.group
    ? status === "working" ? "working"
      : status === "needs you" ? "needs_you"
      : row.group_status === "working" ? "idle" : row.group_status
    : row.group_status
  return { ...row, status, finished, ...(row.group ? { group_status } : {}) }
}

// at: when it last caught up; a read that recent opens the chat without reading it again.
function remember(cache: Map<string, Cached>, opened: OpenSession, at: number) {
  cache.delete(opened.session)
  cache.set(opened.session, { opened, at })
  while (cache.size > CACHED_CHATS) cache.delete(cache.keys().next().value!)
}

export function usePortal() {
  const [me, setMe] = useState<Me | null>(null)
  const [sessionsState, setSessionsState] = useState<"loading" | "ready" | "failed">("loading")
  const [sessions, setSessions] = useState<SessionRow[]>([])
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash))
  const [current, setCurrent] = useState<(OpenSession & { loading: boolean; loadingOlder: boolean; loadError?: string }) | null>(null)
  const [live, setLiveState] = useState<Live | null>(null)
  const liveRef = useRef<Live | null>(null)
  const setLive = useCallback((update: Live | null | ((previous: Live | null) => Live | null)) => {
    liveRef.current = typeof update === "function" ? update(liveRef.current) : update
    setLiveState(liveRef.current)
  }, [])
  const generation = useRef({ request: 0, turn: 0 })
  const [connected, setConnected] = useState(true)
  const [agent, setAgent] = useState<import("@/lib/types").AgentBuild | null>(null)
  // Which agent the portal talks to (Python, Bun) and which are connected.
  const [backend, setBackend] = useState<Backends | null>(null)
  const backendRef = useRef(backend)
  backendRef.current = backend
  // Whether this page's socket to the portal is up; while it's down nothing live arrives.
  const [linked, setLinked] = useState(true)
  const [error, setError] = useState("")
  const [commands, setCommands] = useState<Command[]>([])
  const [notes, setNotes] = useState<CommandNote[]>([])
  const [outbox, setOutboxState] = useState<OutboxItem[]>([])
  const outboxRef = useRef<OutboxItem[]>([])
  const updateOutbox = useCallback((update: (items: OutboxItem[]) => OutboxItem[]) => {
    const next = update(outboxRef.current)
    outboxRef.current = next
    setOutboxState(next)
  }, [])
  const pendingFilesRef = useRef(new Map<string, Attachment[]>())
  // Nako's line about the open chat's last finished turn.
  // Sessions from other ways in (Slack, cron...): which ways there are and which run now.

  const currentRef = useRef(current)
  currentRef.current = current
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const socketRef = useRef<WebSocket | null>(null)
  const retryRef = useRef(1000)
  const cacheRef = useRef(new Map<string, Cached>())
  const inflightRef = useRef(new Map<string, Promise<OpenSession>>())
  const sessionsSeqRef = useRef({ next: 0, applied: 0 })
  const liveStatusRef = useRef(new Map<string, { seq: number; status: Status | null; finished: boolean }>())

  const applyBackend = useCallback((next: Backends) => {
    const moved = backendRef.current !== null && backendRef.current.active !== next.active
    backendRef.current = next
    setBackend(next)
    if (!moved) return
    // Another agent's chats, models and tools: the server follows with sessions.changed.
    if (currentRef.current) navigate("#/")
    cacheRef.current = new Map()
    inflightRef.current = new Map()
    sessionsSeqRef.current.applied = ++sessionsSeqRef.current.next
    liveStatusRef.current.clear()
    clearMiniThreads()
    void reloadMcp()
    void reloadProviders()
    void reloadSecrets()
    api<Command[]>("/api/commands").then(setCommands, () => {})
  }, [])

  // Hover, focus and click share the same request for a particular saved tail.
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

  const loadSessions = useCallback(async () => {
    const seq = ++sessionsSeqRef.current.next
    try {
      const fetched = await api<SessionRow[]>("/api/sessions")
      if (seq < sessionsSeqRef.current.applied) return
      sessionsSeqRef.current.applied = seq
      const liveStatus = liveStatusRef.current
      const rows = fetched.map(row => {
        const newer = liveStatus.get(row.id)
        return newer && newer.seq > seq ? applyStatusToRow(row, newer.status, newer.finished) : row
      })
      for (const [id, entry] of liveStatus) {
        if (entry.seq <= seq) liveStatus.delete(id)
      }
      // The same list again (a reconnect, another tab's change elsewhere) leaves the sidebar as it is.
      setSessions(shown => (JSON.stringify(shown) === JSON.stringify(rows) ? shown : rows))
      setSessionsState("ready")
      rememberTitles(rows)
      rememberGroups(rows.flatMap(r => (r.group ? [r.group] : [])))
      setConnected(true)
    } catch (e) {
      setSessionsState(state => state === "ready" ? state : "failed")
      if (/offline/i.test(String((e as Error).message))) setConnected(false)
    }
  }, [])

  // Rereads the open chat from its last saved row, so older pages already on screen stay.
  const refresh = useCallback(async (session: string, opening = false) => {
    const ticket = { ...generation.current, request: ++generation.current.request }
    const startedLive = liveRef.current
    const valid = () => isCurrentRequest(ticket, generation.current) && currentRef.current?.session === session
    const open = currentRef.current
    const since = open?.session === session ? open.refreshFrom : undefined
    try {
      const opened = await (opening || open?.loading ? read(session, since) : readSessionPage(session, since))
      if (!valid()) return
      // An old link to a thread that was handed off: open the chat where it continues.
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
      // Opening a chat marks it seen on the server too (the notifications chat's posts, any chat's ended turn).
      setSessions(rows => (rows.some(r => r.id === session && (r.unread || r.finished)) ? rows.map(r => (r.id === session ? { ...r, unread: false, finished: false } : r)) : rows))
    } catch (e) {
      if (valid()) {
        if (open?.loading) setCurrent(c => c?.session === session ? { ...c, loadError: (e as Error).message } : c)
        else setError((e as Error).message)
      }
    }
  }, [read, setLive, updateOutbox])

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
  }, [])

  // Socket: hub state, list changes and the open chat's live events.
  const onFrame = useCallback(
    (frame: Frame) => {
      switch (frame.kind) {
        case "agent.build":
          return setAgent(frame.hermes)
        case "hub.connected":
          setConnected(true)
          setAgent(frame.hermes ?? null)
          loadSessions()
          if (currentRef.current) refresh(currentRef.current.session)
          return
        case "hub.disconnected":
          setAgent(null)
          setConnected(false)
          sessionsSeqRef.current.applied = ++sessionsSeqRef.current.next
          liveStatusRef.current.clear()
          setSessions(rows => rows.map(r => (r.status === "working" || r.status === "needs you" || r.group_status === "working" ? applyStatusToRow(r, null, Boolean(r.finished)) : r)))
          setCurrent(c => (c?.running ? { ...c, running: false } : c))
          return
        case "sessions.changed":
          loadSessions()
          // A post can land in the open notifications chat; reading it there also marks it seen.
          if (currentRef.current && !currentRef.current.running) refresh(currentRef.current.session)
          return
        case "status": {
          const finished = Boolean(frame.unread)
          const seq = ++sessionsSeqRef.current.next
          liveStatusRef.current.set(frame.session, { seq, status: frame.status, finished })
          setSessions(rows => rows.map(r => (r.id === frame.session ? applyStatusToRow(r, frame.status, finished) : r)))
          const cached = cacheRef.current.get(frame.session)
          if (cached) {
            cached.at = 0
            cached.opened = { ...cached.opened, status: frame.status, running: frame.status === "working" || frame.status === "needs you" }
          }
          const open = currentRef.current
          if (open?.session === frame.session) {
            if (frame.status === "working" && !open.running) {
              generation.current.turn += 1
              setCurrent(c => (c?.session === frame.session ? { ...c, running: true, status: frame.status } : c))
              setLive(l => l || emptyLive())
            } else if ((frame.status === "done" || frame.status === "failed" || frame.status === null) && open.running) {
              generation.current.turn += 1
              setCurrent(c => (c?.session === frame.session ? { ...c, running: false, queued: [], status: frame.status } : c))
              void refresh(frame.session)
            }
          }
          // A grouped chat's group status comes from its transcript, so the server has to recompute it.
          if (sessionsRef.current.some(r => r.id === frame.session && r.group)) loadSessions()
          return
        }
        case "alert":
        case "status.synced":
        case "sticker":
          return
        case "secrets.changed":
          void reloadSecrets()
          void reloadVoice()
          return
        case "providers.changed":
          void reloadProviders()
          void reloadVoice()
          return
        case "mcp.changed":
          void reloadMcp()
          return
        case "prs.changed":
          return
        case "profile.changed":
          // Another profile's chats: the open one isn't among them any more.
          if (currentRef.current) navigate("#/")
          cacheRef.current = new Map()
          inflightRef.current = new Map()
          clearMiniThreads()
          loadSessions()
          void reloadMcp()
          void reloadVoice()
          return
        case "backend.changed":
          applyBackend({ active: frame.active, backends: frame.backends })
          return
        case "session.moved": {
          // Same chat, new thread: keep what's on screen, listen to the new thread, and swap the address quietly.
          const open = currentRef.current
          if (open?.session !== frame.from) return
          // Messages sent in the old thread still belong to this chat; reread it whole, since its saved
          // rows now sit in the thread before (the new thread's first page includes them).
          const moved = { ...open, session: frame.to, refreshFrom: undefined }
          currentRef.current = moved
          setCurrent(moved)
          updateOutbox(items => items.map(i => (i.session === frame.from ? { ...i, session: frame.to } : i)))
          if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ watch: frame.to }))
          location.replace(`#/c/${frame.to}`)
          loadSessions()
          void refresh(frame.to)
          return
        }
      }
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
      const p = frame.payload || {}
      switch (frame.type) {
        case "message.start":
          generation.current.turn += 1
          setLive(emptyLive())
          setCurrent(c => c && { ...c, running: true })
          break
        case "gateway.message": {
          const message = { id: String(p.id || ""), text: String(p.text || "") }
          setLive(l => {
            const base = l || emptyLive()
            const at = base.messages.findIndex(m => m.id === message.id)
            return {
              ...base,
              messages: at < 0 ? [...base.messages, { ...message, after: base.tools.length }] : base.messages.map((m, i) => (i === at ? { ...m, text: message.text, after: m.text === message.text ? m.after : base.tools.length } : m)),
            }
          })
          break
        }
        case "tool": {
          const tool = { id: String(p.id || ""), name: String(p.name || "tool"), context: String(p.context || ""), state: p.state === "running" ? "running" : p.state === "failed" ? "failed" : "done" } as const
          setLive(l => {
            const base = l || emptyLive()
            const at = tool.id ? base.tools.findIndex(t => t.id === tool.id) : -1
            return { ...base, tools: at < 0 ? [...base.tools, tool] : base.tools.map((t, i) => (i === at ? tool : t)) }
          })
          break
        }
        case "message.queued": {
          const item = { id: String(p.id || ""), text: String(p.text || ""), timestamp: Number(p.timestamp || Date.now() / 1000) }
          if (!item.id) break
          generation.current.turn += 1
          const existing = outboxRef.current.find(i => i.id === item.id)
          updateOutbox(items => items.filter(i => i.id !== item.id))
          pendingFilesRef.current.delete(item.id)
          setCurrent(c => c && { ...c, running: true, queued: upsertQueued(c.queued, existing?.images.length ? { ...item, images: existing.images } : item) })
          break
        }
        case "message.steered": {
          const mid = String(p.id || "")
          const rowId = typeof p.row_id === "number" ? p.row_id : undefined
          setCurrent(c => {
            if (!c) return c
            const promoted = c.queued?.find(q => q.id === mid)
            const nextQueued = removeQueued(c.queued, mid)
            const messages =
              promoted && !(rowId !== undefined && c.messages.some(m => m.role === "user" && m.row_id === rowId))
                ? [...c.messages, { role: "user" as const, text: promoted.text, row_id: rowId ?? `steered-${mid}`, timestamp: promoted.timestamp, images: promoted.images, steered: true }]
                : c.messages
            return { ...c, queued: nextQueued, messages }
          })
          refresh(open.session)
          break
        }
        case "turn.synced": {
          generation.current.turn += 1
          const syncedQueued = Array.isArray(p.queued)
            ? p.queued.flatMap(q =>
                q && typeof q === "object" && "id" in q
                  ? [{ id: String((q as Record<string, unknown>).id || ""), text: String((q as Record<string, unknown>).text || ""), timestamp: Number((q as Record<string, unknown>).timestamp || Date.now() / 1000) }]
                  : [],
              )
            : []
          const syncedLive = p.live && typeof p.live === "object" ? (p.live as Live) : undefined
          setCurrent(c => c && { ...c, running: true, queued: syncedQueued })
          setLive(l => caughtUp(l, syncedLive, l) ?? emptyLive())
          break
        }
        case "message.complete":
          generation.current.turn += 1
          setCurrent(c => c && { ...c, running: false, queued: [] })
          refresh(open.session)
          break
        case "session.title":
          if (p.title) setCurrent(c => c && { ...c, title: String(p.title) })
          break
        case "error":
          setError(String(p.message || "something went wrong"))
          break
      }
    },
    [applyBackend, loadSessions, refresh, setLive, updateOutbox],
  )

  const onFrameRef = useRef(onFrame)
  onFrameRef.current = onFrame

  const connect = useCallback(() => {
    if (socketRef.current && socketRef.current.readyState <= WebSocket.OPEN) return
    const url = new URL("/ws", location.href)
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
    const socket = new WebSocket(url)
    socketRef.current = socket
    socket.onopen = () => {
      retryRef.current = 1000
      setLinked(true)
      socket.send(JSON.stringify({ watch: currentRef.current?.session ?? null, looking: looking() }))
    }
    socket.onmessage = event => {
      let frame: Frame
      try { frame = JSON.parse(event.data) } catch { return }
      if (!frame || typeof frame !== "object" || typeof frame.kind !== "string") return
      onFrameRef.current(frame)
    }
    socket.onclose = () => {
      socketRef.current = null
      setLinked(false)
      setTimeout(() => meRef.current?.signed_in && !movedOrigin(meRef.current.origin) && connect(), retryRef.current)
      retryRef.current = Math.min(retryRef.current * 2, 15000)
    }
  }, [])

  const meRef = useRef(me)
  meRef.current = me

  const boot = useCallback(async () => {
    setError("")
    const who = await api<Me>("/api/me")
    const moved = movedOrigin(who.origin)
    if (moved) {
      socketRef.current?.close()
      socketRef.current = null
      setMe(who)
      followMovedOrigin(moved)
      return
    }
    try { if (who.signed_in) sessionStorage.setItem("portal-seen-session", "1"); else sessionStorage.removeItem("portal-seen-session") } catch { /* Storage can be unavailable. */ }
    setMe(who)
    if (!who.signed_in) return
    if (who.backend) setBackend(who.backend)
    connect()
    await loadSessions()
    api<Command[]>("/api/commands").then(setCommands, () => {})
  }, [connect, loadSessions])

  useEffect(() => {
    whenSignedOut(() => {
      cacheRef.current = new Map()
      inflightRef.current = new Map()
      clearMiniThreads()
      setMe(m => ({ ...(m || { has_passkeys: true, connected: true }), signed_in: false }))
    })
    whenOriginMoved(origin => {
      const moved = movedOrigin(origin)
      if (!moved) return
      socketRef.current?.close()
      socketRef.current = null
      setMe(m => ({ ...(m || { signed_in: false, has_passkeys: true, connected: true }), origin: moved }))
      followMovedOrigin(moved)
    })
    boot().catch(e => setError((e as Error).message))
    const onHash = () => {
      const next = parseRoute(location.hash)
      setRoute(previous => next.view !== "settings" ? next : {
        ...next, fromChat: previous.view === "chat" ? previous.session : previous.view === "settings" ? previous.fromChat : undefined,
      })
    }
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !meRef.current?.signed_in) return
      connect()
      loadSessions()
      if (currentRef.current) refresh(currentRef.current.session)
    }
    // The server holds alerts for the chat on screen; tell it whenever that changes.
    const onLooking = () => {
      const socket = socketRef.current
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ looking: looking() }))
    }
    window.addEventListener("hashchange", onHash)
    document.addEventListener("visibilitychange", onVisible)
    document.addEventListener("visibilitychange", onLooking)
    window.addEventListener("focus", onLooking)
    window.addEventListener("blur", onLooking)
    return () => {
      window.removeEventListener("hashchange", onHash)
      document.removeEventListener("visibilitychange", onVisible)
      document.removeEventListener("visibilitychange", onLooking)
      window.removeEventListener("focus", onLooking)
      window.removeEventListener("blur", onLooking)
    }
  }, [boot, connect, loadSessions, refresh])

  // Opening a chat follows the route.
  const routedSession = route.view === "chat" ? route.session : null
  useEffect(() => {
    if (!me?.signed_in) return
    setError("")
    if (!routedSession) {
      generation.current.turn += 1
      currentRef.current = null
      setCurrent(null)
      setLive(null)
      if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ watch: null }))
      return
    }
    if (currentRef.current?.session === routedSession) return
    const title = sessions.find(s => s.id === routedSession)?.title || ""
    const cached = cacheRef.current.get(routedSession)
    // Seen lately: show it as it was straight away, then catch up from its last saved row.
    generation.current.turn += 1
    const opened = cached
      ? { ...cached.opened, title: cached.opened.title || title, loading: false, loadingOlder: false }
      : { session: routedSession, title, messages: [], start: 0, requests: [], running: false, loading: true, loadingOlder: false }
    currentRef.current = opened
    setCurrent(opened)
    setLive(cached ? cachedLive(cached.opened) : null)
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ watch: routedSession }))
    // A read already on its way (the pointer was on the row) or just finished is the latest page.
    if (!(cached && Date.now() - cached.at < FRESH_MS)) refresh(routedSession, true)
    // sessions is only read for a placeholder title
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routedSession, me?.signed_in, refresh])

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
        generation.current.turn += 1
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
    [setLive, updateOutbox],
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
    [deliver, loadSessions, updateOutbox],
  )

  const resend = useCallback(
    (session: string, clientId: string) => {
      const item = outboxRef.current.find(i => i.session === session && i.id === clientId && i.delivery === "failed")
      if (!item) return
      const now = Date.now() / 1000
      updateOutbox(items => items.map(i => (i.id === clientId ? { ...i, delivery: "sending", timestamp: now } : i)))
      void deliver(session, clientId, item.text, pendingFilesRef.current.get(clientId) ?? [], item.images)
    },
    [deliver, updateOutbox],
  )

  const act = useCallback(
    // True when it went through; a failure shows as the page error instead.
    async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return true
      } catch (e) {
        setError((e as Error).message)
        return false
      }
    },
    [],
  )

  const stop = useCallback(() => act(() => api(sessionPath(currentRef.current!.session, "/stop"), { method: "POST" })), [act])

  const answer = useCallback(
    (id: string, result: unknown) =>
      act(async () => {
        await api(`/api/requests/${encodeURIComponent(id)}`, { method: "POST", body: { result } })
        setCurrent(c => c && { ...c, requests: c.requests.filter(r => r.id !== id) })
      }),
    [act],
  )

  const setName = useCallback(async (name: string) => {
    const saved = await api<{ name: string }>("/api/me/name", { method: "POST", body: { name } })
    setMe(m => (m ? { ...m, name: saved.name } : m))
  }, [])

  const rename = useCallback(
    (session: string, title: string) =>
      act(async () => {
        await api(sessionPath(session, "/title"), { method: "POST", body: { title } })
        setCurrent(c => (c && c.session === session ? { ...c, title } : c))
        await loadSessions()
      }),
    [act, loadSessions],
  )

  const pin = useCallback(
    (session: string, pinned: boolean) =>
      act(async () => {
        await api(sessionPath(session, "/pin"), { method: "POST", body: { pinned } })
        await loadSessions()
      }),
    [act, loadSessions],
  )

  // Chat groups: a chat goes in one (or none, with null); a group is made, renamed, recolored or removed.
  const setGroup = useCallback(
    (session: string, group: string | null) =>
      act(async () => {
        await api(sessionPath(session, "/group"), { method: "POST", body: { group } })
        await loadSessions()
      }),
    [act, loadSessions],
  )

  const createGroup = useCallback(async (name: string) => ChatGroup.parse(await api<unknown>("/api/groups", { method: "POST", body: { name } })), [])

  const updateGroup = useCallback(
    (group: string, change: { name?: string; color?: GroupColor; goal?: string; lead_session?: string | null }) =>
      act(async () => {
        await api(`/api/groups/${encodeURIComponent(group)}`, { method: "POST", body: change })
        await loadSessions()
      }),
    [act, loadSessions],
  )

  const deleteGroup = useCallback(
    (group: string) =>
      act(async () => {
        await api(`/api/groups/${encodeURIComponent(group)}/remove`, { method: "POST", body: {} })
        await loadSessions()
      }),
    [act, loadSessions],
  )

  const archive = useCallback(
    (session: string) =>
      act(async () => {
        await api(sessionPath(session, "/archive"), { method: "POST", body: { archived: true } })
        cacheRef.current.delete(session)
        if (currentRef.current?.session === session) navigate("#/")
        await loadSessions()
      }),
    [act, loadSessions],
  )

  // Every chat still in the list that belongs to the group, archived in one go.
  const archiveGroup = useCallback(
    (group: string) =>
      act(async () => {
        const ids = sessionsRef.current.filter(r => r.group?.id === group).map(r => r.id)
        await api(`/api/groups/${encodeURIComponent(group)}/archive-idle`, { method: "POST", body: { sessions: ids } })
        for (const id of ids) cacheRef.current.delete(id)
        if (currentRef.current && ids.includes(currentRef.current.session)) navigate("#/")
        await loadSessions()
      }),
    [act, loadSessions],
  )

  // Back into the list from Cmd+K's archived results, then open it.
  const unarchive = useCallback(
    (session: string) =>
      act(async () => {
        await api(sessionPath(session, "/archive"), { method: "POST", body: { archived: false } })
        await loadSessions()
        navigate(`#/c/${session}`)
      }),
    [act, loadSessions],
  )

  // `/name arg` in an open chat. Output shows in the chat; `prefill` text goes back to the composer.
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
            generation.current.turn += 1
            setLive(l => l || emptyLive())
            refresh(open.session)
          }
        }
        return done.prefill
      } catch (e) {
        note(`${text.trim()}\n${(e as Error).message}`)
      }
    },
    [refresh, setLive],
  )

  // What's on screen is what going back to a chat shows next time.
  useEffect(() => {
    if (current && !current.loading) {
      const { loading: _loading, loadingOlder: _older, ...opened } = current
      remember(cacheRef.current, { ...opened, live: live ?? undefined }, cacheRef.current.get(current.session)?.at ?? 0)
    }
  }, [current, live])

  return { me, setName, boot, refresh, sessions, sessionsState, route, current, live, outbox, connected, agent, backend, linked, error, setError, send, resend, stop, answer, rename, pin, archive, unarchive, archiveGroup, setGroup, createGroup, updateGroup, deleteGroup, loadOlder, prefetch, commands, command, notes }
}

export type Portal = ReturnType<typeof usePortal>
