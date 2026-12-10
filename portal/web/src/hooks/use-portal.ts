// Portal state: the signed-in user, the chat list, the open chat and its live turn.
// Transcripts are never stored here; every open reads the agent's own history.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { api, whenOriginMoved, whenSignedOut } from "@/lib/api"
import { reloadMcp } from "@/lib/mcp"
import { reloadModules } from "@/lib/modules"
import { clearMiniThreads } from "@/lib/mini-thread"
import { reloadProviders } from "@/lib/providers"
import { reloadSecrets } from "@/lib/secrets"
import { reloadVoice } from "@/lib/voice"
import type { AgentBuild, Command, Frame, Me, Status } from "@/lib/types"
import { type Attachment, followMovedOrigin, movedOrigin, navigate, parseRoute, type Route } from "./portal-route"
import { usePortalSessions } from "./use-portal-sessions"
import { usePortalSocket } from "./use-portal-socket"
import { usePortalThread } from "./use-portal-thread"

export { movedOrigin, navigate, type Attachment, type Route }

type GlobalFrameDeps = {
  setAgent: (agent: AgentBuild | null) => void
  setConnected: (connected: boolean) => void
  loadSessions: () => Promise<void>
  clearDisconnectedStatuses: () => void
  applyLiveStatus: (session: string, status: Status | null, finished: boolean) => boolean
  currentRef: React.RefObject<{ session: string; running: boolean } | null>
  refresh: (session: string, opening?: boolean) => Promise<void>
  markDisconnected: () => void
  applyStatusToThread: (session: string, status: Status | null) => void
  clearCaches: () => void
  handleSessionMoved: (from: string, to: string) => void
  handleThreadFrame: (frame: Extract<Frame, { kind: "request" | "request.closed" | "event" }>) => void
}

const RESOURCE_RELOADS: Partial<Record<Frame["kind"], () => void>> = {
  "secrets.changed": () => { void reloadSecrets(); void reloadVoice() },
  "providers.changed": () => { void reloadProviders(); void reloadVoice() },
  "mcp.changed": () => { void reloadMcp() },
}

function dispatchPortalFrame(frame: Frame, deps: GlobalFrameDeps) {
  const reload = RESOURCE_RELOADS[frame.kind]
  if (reload) { reload(); return }
  switch (frame.kind) {
    case "agent.build":
      deps.setAgent(frame.hermes)
      return
    case "hub.connected":
      deps.setConnected(true)
      deps.setAgent(frame.hermes ?? null)
      void deps.loadSessions()
      if (deps.currentRef.current) void deps.refresh(deps.currentRef.current.session)
      return
    case "hub.disconnected":
      deps.setAgent(null)
      deps.setConnected(false)
      deps.clearDisconnectedStatuses()
      deps.markDisconnected()
      return
    case "sessions.changed":
      void deps.loadSessions()
      if (deps.currentRef.current && !deps.currentRef.current.running) void deps.refresh(deps.currentRef.current.session)
      return
    case "status": {
      const grouped = deps.applyLiveStatus(frame.session, frame.status, Boolean(frame.unread))
      deps.applyStatusToThread(frame.session, frame.status)
      if (grouped) void deps.loadSessions()
      return
    }
    case "profile.changed":
      if (deps.currentRef.current) navigate("#/")
      deps.clearCaches()
      clearMiniThreads()
      void deps.loadSessions()
      void reloadMcp()
      void reloadModules()
      void reloadVoice()
      return
    case "session.moved":
      deps.handleSessionMoved(frame.from, frame.to)
      return
    case "request":
    case "request.closed":
    case "event":
      deps.handleThreadFrame(frame)
      return
    default:
      return
  }
}

export function usePortal() {
  const [me, setMe] = useState<Me | null>(null)
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash))
  const [connected, setConnected] = useState(true)
  const [agent, setAgent] = useState<AgentBuild | null>(null)
  const [error, setError] = useState("")
  const [commands, setCommands] = useState<Command[]>([])

  const meRef = useRef(me)
  useLayoutEffect(() => { meRef.current = me }, [me])

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    try { await fn(); return true } catch (e) { setError((e as Error).message); return false }
  }, [])

  const sendSocketRef = useRef<(payload: Record<string, unknown>) => void>(() => {})
  const onRenamedRef = useRef<(session: string, title: string) => void>(() => {})
  const onArchivedRef = useRef<(ids: readonly string[]) => void>(() => {})

  const sendSocketBridge = useCallback((payload: Record<string, unknown>) => sendSocketRef.current(payload), [])
  const onSessionRenamedBridge = useCallback((session: string, title: string) => onRenamedRef.current(session, title), [])
  const onSessionsArchivedBridge = useCallback((ids: readonly string[]) => onArchivedRef.current(ids), [])

  const {
    sessions, snoozed, sessionsState, sessionsRef, loadSessions, markSeen, applyLiveStatus, clearDisconnectedStatuses,
    rename, pin, snooze, unsnooze, setGroup, createGroup, updateGroup, deleteGroup, archive, archiveGroup, unarchive,
  } = usePortalSessions({ act, setConnected, onSessionRenamed: onSessionRenamedBridge, onSessionsArchived: onSessionsArchivedBridge })

  const routedSession = route.view === "chat" ? route.session : null
  const {
    current, currentRef, live, outbox, notes, refresh, loadOlder, prefetch, send, resend, stop, answer, command,
    clearCaches, syncRoute, applyStatusToThread, handleSessionMoved, handleThreadFrame, onSessionRenamed, onSessionsArchived, markDisconnected,
  } = usePortalThread({ sessionsRef, loadSessions, markSeen, sendSocket: sendSocketBridge, setError, act })

  useLayoutEffect(() => {
    onRenamedRef.current = onSessionRenamed
    onArchivedRef.current = onSessionsArchived
  }, [onSessionRenamed, onSessionsArchived])

  const onFrame = useCallback(
    (frame: Frame) => dispatchPortalFrame(frame, {
      setAgent, setConnected, loadSessions, clearDisconnectedStatuses, applyLiveStatus,
      currentRef, refresh, markDisconnected, applyStatusToThread, clearCaches, handleSessionMoved, handleThreadFrame,
    }),
    [applyLiveStatus, applyStatusToThread, clearCaches, clearDisconnectedStatuses, currentRef, handleSessionMoved, handleThreadFrame, loadSessions, markDisconnected, refresh],
  )

  const { linked, connect, closeSocket, sendSocket } = usePortalSocket({
    meRef,
    currentSession: () => currentRef.current?.session ?? null,
    onFrame,
  })
  useLayoutEffect(() => { sendSocketRef.current = sendSocket }, [sendSocket])

  const boot = useCallback(async () => {
    const who = await api<Me>("/api/me")
    setError("")
    const moved = movedOrigin(who.origin)
    if (moved) {
      closeSocket()
      setMe(who)
      followMovedOrigin(moved)
      return
    }
    try { if (who.signed_in) sessionStorage.setItem("portal-seen-session", "1"); else sessionStorage.removeItem("portal-seen-session") } catch { /* Storage can be unavailable. */ }
    setMe(who)
    if (!who.signed_in) return
    connect()
    await loadSessions()
    api<Command[]>("/api/commands").then(setCommands, () => {})
  }, [closeSocket, connect, loadSessions])

  useEffect(() => {
    let cancelled = false
    whenSignedOut(() => {
      clearCaches()
      clearMiniThreads()
      setMe(m => ({ ...(m || { has_passkeys: true, connected: true }), signed_in: false }))
    })
    whenOriginMoved(origin => {
      const moved = movedOrigin(origin)
      if (!moved) return
      closeSocket()
      setMe(m => ({ ...(m || { signed_in: false, has_passkeys: true, connected: true }), origin: moved }))
      followMovedOrigin(moved)
    })
    void Promise.resolve().then(() => boot()).catch(e => {
      if (!cancelled) setError((e as Error).message)
    })
    const onHash = () => {
      const next = parseRoute(location.hash)
      setRoute(previous => next.view !== "settings" ? next : {
        ...next, fromChat: previous.view === "chat" ? previous.session : previous.view === "settings" ? previous.fromChat : undefined,
      })
    }
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !meRef.current?.signed_in) return
      connect()
      void loadSessions()
      if (currentRef.current) void refresh(currentRef.current.session)
    }
    window.addEventListener("hashchange", onHash)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      cancelled = true
      window.removeEventListener("hashchange", onHash)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [boot, clearCaches, closeSocket, connect, currentRef, loadSessions, refresh])

  useEffect(() => {
    if (!me?.signed_in) return
    syncRoute(routedSession)
  }, [me?.signed_in, routedSession, syncRoute])

  const setName = useCallback(async (name: string) => {
    const saved = await api<{ name: string }>("/api/me/name", { method: "POST", body: { name } })
    setMe(m => (m ? { ...m, name: saved.name } : m))
  }, [])

  return {
    me, setName, boot, refresh, sessions, snoozed, sessionsState, route, current, live, outbox,
    connected, agent, linked, error, setError, send, resend, stop, answer,
    rename, pin, snooze, unsnooze, archive, unarchive, archiveGroup, setGroup, createGroup, updateGroup, deleteGroup,
    loadOlder, prefetch, commands, command, notes,
  }
}

export type Portal = ReturnType<typeof usePortal>
