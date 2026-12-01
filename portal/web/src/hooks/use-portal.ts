// Portal state: the signed-in user, the chat list, the open chat and its live turn.
import { useCallback, useEffect, useRef, useState } from "react"
import type { ModelSelection } from "@/components/portal/model-picker"
import { api, messageForm, sessionPath, whenOriginMoved, whenSignedOut } from "@/lib/api"
import { d } from "@/lib/decode"
import { desktopApp } from "@/lib/desktop-window"
import { id as makeId } from "@/lib/id"
import { reloadMcp } from "@/lib/mcp"
import { cachedLive, caughtUp, isCurrentRequest, type OutboxItem, pruneOutbox, reconcileSession, removeQueued, upsertQueued } from "@/lib/portal-state"
import { reloadProviders } from "@/lib/providers"
import { reloadPrs } from "@/lib/prs"
import { reloadSecrets } from "@/lib/secrets"
import { rememberGroups, rememberTitles } from "@/lib/session-refs"
import { type AgentBuild, type Backends, ChatGroup, type Command, type CommandNote, type Frame, type GroupColor, type Live, type Me, type OpenSession, type Outside, type SessionRow } from "@/lib/types"
import { reloadVoice } from "@/lib/voice"

const looking = () => document.visibilityState === "visible" && document.hasFocus()
const emptyLive = (): Live => ({ messages: [], tools: [] })
const OUTSIDE_POLL_MS = 4000
const CACHED_CHATS = 24
const FRESH_MS = 3000

export type Route = { view: "list" } | { view: "new" } | { view: "settings"; page: string | null; fromChat?: string } | { view: "chat"; session: string } | { view: "outside" } | { view: "reviews" } | { view: "desktop"; query: string }
export type Attachment = { url: string; filename?: string; mediaType: string }
type CurrentSession = OpenSession & { loading: boolean; loadingOlder: boolean; loadError?: string }
type Cached = { opened: OpenSession; at: number }

const STATIC_ROUTES: Record<string, Route> = {
  "#/new": { view: "new" },
  "#/elsewhere": { view: "outside" },
  "#/reviews": { view: "reviews" },
  "#/mesh": { view: "settings", page: "mesh" },
  "#/environments": { view: "settings", page: "environments" },
}

function parseRoute(hash: string): Route {
  if (hash in STATIC_ROUTES) return STATIC_ROUTES[hash]
  const chat = hash.match(/^#\/c\/([\w.-]+)/)
  if (chat) return { view: "chat", session: chat[1] }
  const settings = hash.match(/^#\/settings(?:\/([\w-]+))?$/)
  if (settings) return { view: "settings", page: settings[1] ?? null }
  if (hash.startsWith("#/desktop?")) return { view: "desktop", query: hash.slice("#/desktop?".length) }
  return { view: "list" }
}

export function navigate(hash: string) {
  if (location.hash !== hash) location.hash = hash
}

export function movedOrigin(origin?: string | null): string | null {
  if (!origin) return null
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== location.origin ? parsed.origin : null
  } catch {
    return null
  }
}

function followMovedOrigin(moved: string) {
  if (/NakoDesktop\//.test(navigator.userAgent)) void desktopApp()?.invoke("switch_origin").catch(() => {})
  else if (!/NakoAndroid\//.test(navigator.userAgent)) location.replace(`${moved}${location.pathname}${location.search}${location.hash}`)
}

function remember(cache: Map<string, Cached>, opened: OpenSession, at: number) {
  cache.delete(opened.session)
  cache.set(opened.session, { opened, at })
  while (cache.size > CACHED_CHATS) cache.delete(cache.keys().next().value!)
}

function mergeGatewayMessage(l: Live | null, id: string, text: string): Live {
  const base = l || emptyLive()
  const at = base.messages.findIndex(m => m.id === id)
  return {
    ...base,
    messages: at < 0
      ? [...base.messages, { id, text, after: base.tools.length }]
      : base.messages.map((m, i) => (i === at ? { ...m, text, after: m.text === text ? m.after : base.tools.length } : m)),
  }
}

function mergeLiveTool(l: Live | null, p: Record<string, unknown>): Live {
  const base = l || emptyLive()
  const tool = { id: String(p.id || ""), name: String(p.name || "tool"), context: String(p.context || ""), state: p.state === "running" ? "running" : p.state === "failed" ? "failed" : "done" } as const
  const at = tool.id ? base.tools.findIndex(t => t.id === tool.id) : -1
  return { ...base, tools: at < 0 ? [...base.tools, tool] : base.tools.map((t, i) => (i === at ? tool : t)) }
}

function parseSyncedQueued(raw: unknown) {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(q =>
    q && typeof q === "object" && "id" in q
      ? [{ id: String((q as Record<string, unknown>).id || ""), text: String((q as Record<string, unknown>).text || ""), timestamp: Number((q as Record<string, unknown>).timestamp || Date.now() / 1000) }]
      : [],
  )
}

export function usePortal() {
  const [me, setMe] = useState<Me | null>(null)
  const [sessionsState, setSessionsState] = useState<"loading" | "ready" | "failed">("loading")
  const [sessions, setSessions] = useState<SessionRow[]>([])
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash))
  const [current, setCurrent] = useState<CurrentSession | null>(null)
  const [live, setLiveState] = useState<Live | null>(null)
  const liveRef = useRef<Live | null>(null)
  const setLive = useCallback((update: Live | null | ((previous: Live | null) => Live | null)) => {
    liveRef.current = typeof update === "function" ? update(liveRef.current) : update
    setLiveState(liveRef.current)
  }, [])
  const generation = useRef({ request: 0, turn: 0 })
  const [connected, setConnected] = useState(true)
  const [agent, setAgent] = useState<AgentBuild | null>(null)
  const [backend, setBackend] = useState<Backends | null>(null)
  const backendRef = useRef(backend)
  backendRef.current = backend
  const [machinesSeen, setMachinesSeen] = useState(0)
  const [linked, setLinked] = useState(true)
  const [error, setError] = useState("")
  const [commands, setCommands] = useState<Command[]>([])
  const [notes, setNotes] = useState<CommandNote[]>([])
  const [outbox, setOutboxState] = useState<OutboxItem[]>([])
  const outboxRef = useRef<OutboxItem[]>([])
  const updateOutbox = useCallback((update: (items: OutboxItem[]) => OutboxItem[]) => {
    outboxRef.current = update(outboxRef.current)
    setOutboxState(outboxRef.current)
  }, [])
  const pendingFilesRef = useRef(new Map<string, Attachment[]>())
  const [signOff, setSignOff] = useState<{ session: string; text: string } | null>(null)
  const [outside, setOutside] = useState<Outside>({ sources: [], running: [] })

  const currentRef = useRef(current); currentRef.current = current
  const sessionsRef = useRef(sessions); sessionsRef.current = sessions
  const meRef = useRef(me); meRef.current = me
  const socketRef = useRef<WebSocket | null>(null)
  const retryRef = useRef(1000)
  const cacheRef = useRef(new Map<string, Cached>())
  const inflightRef = useRef(new Map<string, Promise<OpenSession>>())

  const applyBackend = useCallback((next: Backends) => {
    const moved = backendRef.current !== null && backendRef.current.active !== next.active
    backendRef.current = next
    setBackend(next)
    if (!moved) return
    if (currentRef.current) navigate("#/")
    cacheRef.current.clear()
    void reloadMcp(); void reloadProviders(); void reloadSecrets()
    void api<Command[]>("/api/commands").then(setCommands, () => {})
  }, [])

  const read = useCallback((session: string) => {
    const pending = inflightRef.current.get(session)
    if (pending) return pending
    const reading = api<OpenSession>(sessionPath(session)).finally(() => inflightRef.current.delete(session))
    inflightRef.current.set(session, reading)
    void reading.then(opened => remember(cacheRef.current, opened, Date.now()), () => {})
    return reading
  }, [])

  const prefetch = useCallback((session: string) => {
    const cached = cacheRef.current.get(session)
    if (currentRef.current?.session === session || (cached && Date.now() - cached.at < FRESH_MS)) return
    void read(session).catch(() => {})
  }, [read])

  const loadSessions = useCallback(async () => {
    try {
      const rows = await api<SessionRow[]>("/api/sessions")
      setSessions(shown => (JSON.stringify(shown) === JSON.stringify(rows) ? shown : rows))
      setSessionsState("ready")
      rememberTitles(rows)
      rememberGroups(rows.flatMap(r => (r.group ? [r.group] : [])))
      setConnected(true)
    } catch (e) {
      setSessionsState(state => (state === "ready" ? state : "failed"))
      if (/offline/i.test(String((e as Error).message))) setConnected(false)
    }
  }, [])

  const refresh = useCallback(async (session: string) => {
    const ticket = { ...generation.current, request: ++generation.current.request }
    const startedLive = liveRef.current
    const valid = () => isCurrentRequest(ticket, generation.current) && currentRef.current?.session === session
    const open = currentRef.current
    const since = open?.session === session && !open.loading ? `?since=${open.start}` : ""
    try {
      const opened = await (since ? api<OpenSession>(sessionPath(session) + since) : read(session))
      if (!valid()) return
      setCurrent(c => (c?.session === session && valid() ? { ...reconcileSession(c, opened), loadError: undefined } : c))
      updateOutbox(items => {
        const own = items.filter(i => i.session === session)
        if (!own.length) return items
        const kept = new Set(pruneOutbox(own, opened.messages, opened.queued).map(i => i.id))
        return items.filter(i => i.session !== session || kept.has(i.id))
      })
      setLive(l => (opened.running ? caughtUp(l, opened.live, startedLive) : null))
      setSessions(rows => (rows.some(r => r.id === session && (r.unread || r.finished)) ? rows.map(r => (r.id === session ? { ...r, unread: false, finished: false } : r)) : rows))
    } catch (e) {
      if (!valid()) return
      if (open?.loading) setCurrent(c => (c?.session === session ? { ...c, loadError: (e as Error).message } : c))
      else setError((e as Error).message)
    }
  }, [read, setLive, updateOutbox])

  const loadOlder = useCallback(async () => {
    const open = currentRef.current
    if (!open || open.loading || open.loadingOlder || open.start === 0) return
    const { session, start } = open
    setCurrent(c => (c?.session === session ? { ...c, loadingOlder: true } : c))
    try {
      const older = await api<OpenSession>(sessionPath(session, `?before=${start}`))
      setCurrent(c => (c?.session === session && c.start === start ? { ...c, start: older.start, messages: [...older.messages, ...c.messages], loadingOlder: false } : c))
    } catch (e) {
      setCurrent(c => (c?.session === session ? { ...c, loadingOlder: false } : c))
      setError((e as Error).message)
    }
  }, [])

  const onSessionEvent = useCallback((session: string, type: string, p: Record<string, unknown>) => {
    switch (type) {
      case "message.start":
        generation.current.turn += 1; setSignOff(null); setLive(emptyLive()); setCurrent(c => c && { ...c, running: true }); break
      case "gateway.message":
        setLive(l => mergeGatewayMessage(l, String(p.id || ""), String(p.text || ""))); break
      case "tool":
        setLive(l => mergeLiveTool(l, p)); break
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
        const mid = String(p.id || ""), rowId = typeof p.row_id === "number" ? p.row_id : undefined
        setCurrent(c => {
          if (!c) return c
          const promoted = c.queued?.find(q => q.id === mid)
          const messages = promoted && !(rowId !== undefined && c.messages.some(m => m.role === "user" && m.row_id === rowId))
            ? [...c.messages, { role: "user" as const, text: promoted.text, row_id: rowId ?? `steered-${mid}`, timestamp: promoted.timestamp, images: promoted.images, steered: true }]
            : c.messages
          return { ...c, queued: removeQueued(c.queued, mid), messages }
        })
        void refresh(session)
        break
      }
      case "turn.synced":
        generation.current.turn += 1
        setCurrent(c => c && { ...c, running: true, queued: parseSyncedQueued(p.queued) })
        setLive(l => caughtUp(l, p.live && typeof p.live === "object" ? (p.live as Live) : undefined, l) ?? emptyLive())
        break
      case "message.complete":
        generation.current.turn += 1; setCurrent(c => c && { ...c, running: false, queued: [] }); void refresh(session); break
      case "signoff":
        setSignOff({ session, text: String(p.text || "") }); break
      case "session.title":
        if (p.title) setCurrent(c => c && { ...c, title: String(p.title) }); break
      case "error":
        setError(String(p.message || "something went wrong")); break
    }
  }, [refresh, setLive, updateOutbox])

  const onFrame = useCallback((frame: Frame) => {
    switch (frame.kind) {
      case "agent.build": return setAgent(frame.hermes)
      case "hub.connected": setConnected(true); setAgent(frame.hermes ?? null); void loadSessions(); if (currentRef.current) void refresh(currentRef.current.session); return
      case "hub.disconnected": setAgent(null); return setConnected(false)
      case "sessions.changed": void loadSessions(); if (currentRef.current && !currentRef.current.running) void refresh(currentRef.current.session); return
      case "status":
        setSessions(rows => rows.map(r => (r.id === frame.session ? { ...r, status: frame.status, finished: Boolean(frame.unread) } : r)))
        if (sessionsRef.current.some(r => r.id === frame.session && r.group)) void loadSessions()
        return
      case "outside": {
        const next = { sources: frame.sources, running: frame.running }
        setOutside(shown => (JSON.stringify(shown) === JSON.stringify(next) ? shown : next)); return
      }
      case "alert": case "status.synced": case "sticker": return
      case "machines.changed": setMachinesSeen(n => n + 1); return
      case "secrets.changed": void reloadSecrets(); void reloadVoice(); return
      case "providers.changed": void reloadProviders(); void reloadVoice(); return
      case "mcp.changed": void reloadMcp(); return
      case "prs.changed": void reloadPrs(); return
      case "profile.changed":
        if (currentRef.current) navigate("#/")
        cacheRef.current.clear(); void loadSessions(); void reloadMcp(); void reloadVoice(); return
      case "backend.changed": applyBackend({ active: frame.active, backends: frame.backends }); return
    }
    const open = currentRef.current
    if (!open || frame.session !== open.session) return
    if (frame.kind === "request") { setCurrent(c => c && { ...c, requests: [...c.requests.filter(r => r.id !== frame.request.id), frame.request] }); return }
    if (frame.kind === "request.closed") { setCurrent(c => c && { ...c, requests: c.requests.filter(r => r.id !== frame.id) }); return }
    onSessionEvent(open.session, frame.type, frame.payload || {})
  }, [applyBackend, loadSessions, onSessionEvent, refresh])

  const onFrameRef = useRef(onFrame); onFrameRef.current = onFrame

  const connect = useCallback(() => {
    if (socketRef.current && socketRef.current.readyState <= WebSocket.OPEN) return
    const url = new URL("/ws", location.href)
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
    const socket = new WebSocket(url)
    socketRef.current = socket
    socket.onopen = () => {
      retryRef.current = 1000; setLinked(true)
      socket.send(JSON.stringify({ watch: currentRef.current?.session ?? null, looking: looking() }))
    }
    socket.onmessage = event => {
      let frame: Frame
      try { frame = JSON.parse(event.data) } catch { return }
      if (frame && typeof frame === "object" && typeof frame.kind === "string") onFrameRef.current(frame)
    }
    socket.onclose = () => {
      socketRef.current = null; setLinked(false)
      setTimeout(() => meRef.current?.signed_in && !movedOrigin(meRef.current.origin) && connect(), retryRef.current)
      retryRef.current = Math.min(retryRef.current * 2, 15000)
    }
  }, [])

  const boot = useCallback(async () => {
    setError("")
    const who = await api<Me>("/api/me")
    const moved = movedOrigin(who.origin)
    if (moved) { socketRef.current?.close(); socketRef.current = null; setMe(who); followMovedOrigin(moved); return }
    try { if (who.signed_in) sessionStorage.setItem("portal-seen-session", "1"); else sessionStorage.removeItem("portal-seen-session") } catch { /* ignore storage errors */ }
    setMe(who)
    if (!who.signed_in) return
    if (who.backend) setBackend(who.backend)
    connect()
    await loadSessions()
    void api<Command[]>("/api/commands").then(setCommands, () => {})
  }, [connect, loadSessions])

  useEffect(() => {
    whenSignedOut(() => setMe(m => ({ ...(m || { has_passkeys: true, connected: true }), signed_in: false })))
    whenOriginMoved(origin => {
      const moved = movedOrigin(origin)
      if (!moved) return
      socketRef.current?.close(); socketRef.current = null
      setMe(m => ({ ...(m || { signed_in: false, has_passkeys: true, connected: true }), origin: moved }))
      followMovedOrigin(moved)
    })
    void boot().catch(e => setError((e as Error).message))
    const onHash = () => {
      const next = parseRoute(location.hash)
      setRoute(previous => (next.view !== "settings" ? next : { ...next, fromChat: previous.view === "chat" ? previous.session : previous.view === "settings" ? previous.fromChat : undefined }))
    }
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !meRef.current?.signed_in) return
      connect(); void loadSessions(); if (currentRef.current) void refresh(currentRef.current.session)
    }
    const onLooking = () => { if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ looking: looking() })) }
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

  const routedSession = route.view === "chat" ? route.session : null
  useEffect(() => {
    if (!me?.signed_in) return
    setError("")
    if (!routedSession) {
      generation.current.turn += 1; currentRef.current = null; setCurrent(null); setLive(null)
      if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ watch: null }))
      return
    }
    if (currentRef.current?.session === routedSession) return
    const title = sessions.find(s => s.id === routedSession)?.title || ""
    const cached = cacheRef.current.get(routedSession)
    const reading = inflightRef.current.has(routedSession)
    generation.current.turn += 1
    const opened: CurrentSession = cached
      ? { ...cached.opened, title: cached.opened.title || title, loading: false, loadingOlder: false }
      : { session: routedSession, title, messages: [], start: 0, requests: [], running: false, loading: true, loadingOlder: false }
    currentRef.current = opened; setCurrent(opened); setLive(cached ? cachedLive(cached.opened) : null)
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ watch: routedSession }))
    if (!(cached && !reading && Date.now() - cached.at < FRESH_MS)) void refresh(routedSession)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routedSession, me?.signed_in, refresh])

  const watchedSession = current && current.source && current.source !== "portal" ? current.session : null
  const watchedRunning = Boolean(watchedSession && outside.running.includes(watchedSession))
  useEffect(() => {
    if (!watchedSession || !watchedRunning) return
    const timer = setInterval(() => void refresh(watchedSession), OUTSIDE_POLL_MS)
    return () => { clearInterval(timer); if (currentRef.current?.session === watchedSession) void refresh(watchedSession) }
  }, [watchedSession, watchedRunning, refresh])

  const deliver = useCallback(async (session: string, clientId: string, text: string, attachments: Attachment[], images: string[]) => {
    const form = messageForm(text, attachments)
    form.set("id", clientId)
    try {
      const ack = await api<{ status?: string; id?: string; row_id?: number; timestamp?: number }>(sessionPath(session, "/messages"), { method: "POST", form })
      generation.current.turn += 1; pendingFilesRef.current.delete(clientId)
      if (ack.status === "queued") {
        const item = { id: ack.id || clientId, text, timestamp: ack.timestamp ?? Date.now() / 1000, ...(images.length ? { images } : {}) }
        updateOutbox(items => items.filter(i => i.id !== clientId))
        setCurrent(c => (c?.session === session ? { ...c, running: true, queued: upsertQueued(c.queued, item) } : c))
      } else {
        updateOutbox(items => items.map(i => (i.id === clientId ? { ...i, delivery: "sent", row_id: ack.row_id, timestamp: ack.timestamp ?? i.timestamp } : i)))
        setCurrent(c => (c?.session === session ? { ...c, running: true } : c))
        if (currentRef.current?.session === session) setLive(l => l || emptyLive())
      }
    } catch {
      updateOutbox(items => items.map(i => (i.id === clientId ? { ...i, delivery: "failed" } : i)))
    }
  }, [setLive, updateOutbox])

  const send = useCallback(async (text: string, attachments: Attachment[], model?: ModelSelection) => {
    for (const a of attachments) {
      if (!a.url.startsWith("data:")) throw new Error(`Couldn't read ${a.filename || "file"}. Please attach it again.`)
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
    const form = messageForm(text, attachments)
    if (model) form.set("model", JSON.stringify(model))
    try {
      const created = d.object({ session: d.string(), confirmation: d.string().optional(), message: d.string().optional() }).parse(await api<unknown>("/api/sessions", { method: "POST", form }))
      if (created.confirmation) {
        if (!window.confirm(created.message)) throw new Error("Message not sent")
        const selected = d.object({ confirmation: d.string().optional() }).parse(await api<unknown>(sessionPath(created.session, "/model"), { method: "POST", body: { ...model, confirm: created.confirmation } }))
        if (selected.confirmation) throw new Error("Model selection changed. Pick it again before sending.")
        await api(sessionPath(created.session, "/messages"), { method: "POST", form })
      }
      await loadSessions(); navigate(`#/c/${created.session}`)
    } catch (e) { setError((e as Error).message); throw e }
  }, [deliver, loadSessions, updateOutbox])

  const resend = useCallback((session: string, clientId: string) => {
    const item = outboxRef.current.find(i => i.session === session && i.id === clientId && i.delivery === "failed")
    if (!item) return
    const now = Date.now() / 1000
    updateOutbox(items => items.map(i => (i.id === clientId ? { ...i, delivery: "sending", timestamp: now } : i)))
    void deliver(session, clientId, item.text, pendingFilesRef.current.get(clientId) ?? [], item.images)
  }, [deliver, updateOutbox])

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    try { await fn(); return true }
    catch (e) { setError((e as Error).message); return false }
  }, [])
  const postAndReload = useCallback((path: string, body: unknown, after?: () => void) =>
    act(async () => { await api(path, { method: "POST", body }); after?.(); await loadSessions() }), [act, loadSessions])

  const stop = useCallback(() => act(() => api(sessionPath(currentRef.current!.session, "/stop"), { method: "POST" })), [act])
  const answer = useCallback((id: string, result: unknown) => act(async () => {
    await api(`/api/requests/${encodeURIComponent(id)}`, { method: "POST", body: { result } })
    setCurrent(c => c && { ...c, requests: c.requests.filter(r => r.id !== id) })
  }), [act])
  const setName = useCallback(async (name: string) => {
    const saved = await api<{ name: string }>("/api/me/name", { method: "POST", body: { name } })
    setMe(m => (m ? { ...m, name: saved.name } : m))
  }, [])
  const rename = useCallback((session: string, title: string) =>
    postAndReload(sessionPath(session, "/title"), { title }, () => setCurrent(c => (c?.session === session ? { ...c, title } : c))), [postAndReload])
  const pin = useCallback((session: string, pinned: boolean) => postAndReload(sessionPath(session, "/pin"), { pinned }), [postAndReload])
  const setGroup = useCallback((session: string, group: string | null) => postAndReload(sessionPath(session, "/group"), { group }), [postAndReload])
  const createGroup = useCallback(async (name: string) => ChatGroup.parse(await api<unknown>("/api/groups", { method: "POST", body: { name } })), [])
  const updateGroup = useCallback((group: string, change: { name?: string; color?: GroupColor; goal?: string; lead_session?: string | null }) =>
    postAndReload(`/api/groups/${encodeURIComponent(group)}`, change), [postAndReload])
  const deleteGroup = useCallback((group: string) => postAndReload(`/api/groups/${encodeURIComponent(group)}/remove`, {}), [postAndReload])
  const archive = useCallback((session: string) =>
    postAndReload(sessionPath(session, "/archive"), { archived: true }, () => { cacheRef.current.delete(session); if (currentRef.current?.session === session) navigate("#/") }), [postAndReload])
  const archiveGroup = useCallback((group: string) => {
    const ids = sessionsRef.current.filter(r => r.group?.id === group).map(r => r.id)
    return postAndReload(`/api/groups/${encodeURIComponent(group)}/archive-idle`, { sessions: ids }, () => {
      for (const id of ids) cacheRef.current.delete(id)
      if (currentRef.current && ids.includes(currentRef.current.session)) navigate("#/")
    })
  }, [postAndReload])
  const unarchive = useCallback((session: string) =>
    act(async () => { await api(sessionPath(session, "/archive"), { method: "POST", body: { archived: false } }); await loadSessions(); navigate(`#/c/${session}`) }), [act, loadSessions])

  const command = useCallback(async (text: string): Promise<string | undefined> => {
    const open = currentRef.current
    if (!open) { setError("Open a chat to run commands"); return }
    setError("")
    const note = (body: string) => setNotes(n => [...n, { session: open.session, at: open.start + open.messages.length, text: body, key: `note-${Date.now()}-${n.length}` }])
    try {
      const done = await api<{ output?: string | null; prefill?: string; sent?: boolean }>(sessionPath(open.session, "/command"), { method: "POST", body: { text } })
      note(done.output ? `${text.trim()}\n${done.output}` : text.trim())
      if (done.sent) {
        setCurrent(c => (c?.session === open.session ? { ...c, running: true } : c))
        if (currentRef.current?.session === open.session) { generation.current.turn += 1; setLive(l => l || emptyLive()); void refresh(open.session) }
      }
      return done.prefill
    } catch (e) { note(`${text.trim()}\n${(e as Error).message}`) }
  }, [refresh, setLive])

  useEffect(() => {
    if (current && !current.loading) {
      const { loading: _loading, loadingOlder: _older, ...opened } = current
      remember(cacheRef.current, { ...opened, live: live ?? undefined }, cacheRef.current.get(current.session)?.at ?? 0)
    }
  }, [current, live])

  return { me, setName, boot, refresh, sessions, sessionsState, outside, route, current, live, outbox, connected, agent, backend, linked, error, setError, send, resend, stop, answer, rename, pin, archive, unarchive, archiveGroup, setGroup, createGroup, updateGroup, deleteGroup, loadOlder, prefetch, commands, command, notes, signOff, machinesSeen }
}

export type Portal = ReturnType<typeof usePortal>
