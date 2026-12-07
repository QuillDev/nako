/** Pure route parsing, canonical-origin checks, and session cache helpers for Portal. */
import { desktopApp } from "@/lib/desktop-window"
import type { Live, OpenSession, SessionRow, Status } from "@/lib/types"

/** Whether this page is on screen and focused, i.e. you'd see a reply land without an alert. */
export const looking = () => document.visibilityState === "visible" && document.hasFocus()

export type Route =
  | { view: "list" }
  | { view: "new" }
  | { view: "settings"; page: string | null; fromChat?: string }
  | { view: "docs"; docId: string | null; tab: string | null }
  | { view: "chat"; session: string }
  | { view: "desktop"; query: string }

export type Attachment = { url: string; filename?: string; mediaType: string }

export type ActiveSession = OpenSession & { loading: boolean; loadingOlder: boolean; loadError?: string }

export type Cached = { opened: OpenSession; at: number }

// Chats opened or hovered lately, kept so going back to one shows it at once while it rereads.
export const CACHED_CHATS = 24
// A prefetch this fresh opens the chat without reading it again.
export const FRESH_MS = 3000

export const emptyLive = (): Live => ({ messages: [], tools: [] })

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function parseRoute(hash: string): Route {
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

export function followMovedOrigin(moved: string) {
  if (isDesktopShell()) {
    void desktopApp()?.invoke("switch_origin").catch(() => {})
  } else if (!isAndroidShell()) {
    location.replace(`${moved}${location.pathname}${location.search}${location.hash}`)
  }
}

export function applyStatusToRow(row: SessionRow, status: Status | null, finished: boolean): SessionRow {
  const group_status = row.group
    ? status === "working" ? "working"
      : status === "needs you" ? "needs_you"
      : row.group_status === "working" ? "idle" : row.group_status
    : row.group_status
  return { ...row, status, finished, ...(row.group ? { group_status } : {}) }
}

// at: when it last caught up; a read that recent opens the chat without reading it again.
export function remember(cache: Map<string, Cached>, opened: OpenSession, at: number) {
  cache.delete(opened.session)
  cache.set(opened.session, { opened, at })
  while (cache.size > CACHED_CHATS) cache.delete(cache.keys().next().value!)
}
