/** Sidebar session list, live status race resolution, and chat/group mutations. */
import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { api, sessionPath } from "@/lib/api"
import { rememberGroups, rememberTitles } from "@/lib/session-refs"
import { ChatGroup, type GroupColor, type SessionRow, type SnoozedSession, type Status } from "@/lib/types"
import { applyStatusToRow, navigate } from "./portal-route"

type UsePortalSessionsOptions = {
  act: (fn: () => Promise<unknown>) => Promise<boolean>
  setConnected: (connected: boolean) => void
  onSessionRenamed: (session: string, title: string) => void
  onSessionsArchived: (ids: readonly string[]) => void
}

export function usePortalSessions({ act, setConnected, onSessionRenamed, onSessionsArchived }: UsePortalSessionsOptions) {
  const [sessionsState, setSessionsState] = useState<"loading" | "ready" | "failed">("loading")
  const [sessions, setSessions] = useState<SessionRow[]>([])
  const [snoozed, setSnoozed] = useState<SnoozedSession[]>([])
  const sessionsRef = useRef(sessions)
  useLayoutEffect(() => {
    sessionsRef.current = sessions
  }, [sessions])
  const sessionsSeqRef = useRef({ next: 0, applied: 0 })
  const liveStatusRef = useRef(new Map<string, { seq: number; status: Status | null; finished: boolean }>())

  const loadSessions = useCallback(async () => {
    const seq = ++sessionsSeqRef.current.next
    try {
      const [fetched, fetchedSnoozed] = await Promise.all([
        api<SessionRow[]>("/api/sessions"),
        api<SnoozedSession[]>("/api/sessions?snoozed=only").catch(() => [] as SnoozedSession[]),
      ])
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
      setSnoozed(shown => (JSON.stringify(shown) === JSON.stringify(fetchedSnoozed) ? shown : fetchedSnoozed))
      setSessionsState("ready")
      rememberTitles([...rows, ...fetchedSnoozed])
      rememberGroups(rows.flatMap(r => (r.group ? [r.group] : [])))
      setConnected(true)
    } catch (e) {
      setSessionsState(state => state === "ready" ? state : "failed")
      if (/offline/i.test(String((e as Error).message))) setConnected(false)
    }
  }, [setConnected])

  const markSeen = useCallback((session: string) => {
    setSessions(rows => (rows.some(r => r.id === session && (r.unread || r.finished)) ? rows.map(r => (r.id === session ? { ...r, unread: false, finished: false } : r)) : rows))
  }, [])

  const applyLiveStatus = useCallback((session: string, status: Status | null, finished: boolean) => {
    const seq = ++sessionsSeqRef.current.next
    liveStatusRef.current.set(session, { seq, status, finished })
    setSessions(rows => rows.map(r => (r.id === session ? applyStatusToRow(r, status, finished) : r)))
    return sessionsRef.current.some(r => r.id === session && r.group)
  }, [])

  const clearDisconnectedStatuses = useCallback(() => {
    sessionsSeqRef.current.applied = ++sessionsSeqRef.current.next
    liveStatusRef.current.clear()
    setSessions(rows => rows.map(r => (r.status === "working" || r.status === "needs you" || r.group_status === "working" ? applyStatusToRow(r, null, Boolean(r.finished)) : r)))
  }, [])

  const rename = useCallback(
    (session: string, title: string) =>
      act(async () => {
        await api(sessionPath(session, "/title"), { method: "POST", body: { title } })
        onSessionRenamed(session, title)
        await loadSessions()
      }),
    [act, loadSessions, onSessionRenamed],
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
        onSessionsArchived([session])
        await loadSessions()
      }),
    [act, loadSessions, onSessionsArchived],
  )

  const snooze = useCallback(
    (session: string, until: number) =>
      act(async () => {
        await api(sessionPath(session, "/snooze"), { method: "POST", body: { until } })
        onSessionsArchived([session])
        await loadSessions()
      }),
    [act, loadSessions, onSessionsArchived],
  )

  const unsnooze = useCallback(
    (session: string) =>
      act(async () => {
        await api(sessionPath(session, "/snooze"), { method: "POST", body: { until: null } })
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
        onSessionsArchived(ids)
        await loadSessions()
      }),
    [act, loadSessions, onSessionsArchived],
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

  return {
    sessions,
    snoozed,
    sessionsState,
    sessionsRef,
    loadSessions,
    markSeen,
    applyLiveStatus,
    clearDisconnectedStatuses,
    rename,
    pin,
    snooze,
    unsnooze,
    setGroup,
    createGroup,
    updateGroup,
    deleteGroup,
    archive,
    archiveGroup,
    unarchive,
  }
}
