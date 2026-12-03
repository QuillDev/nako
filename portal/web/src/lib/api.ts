import { refreshRow } from "./portal-state"
import type { OpenSession } from "./types"

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

let onSignedOut: () => void = () => {}
export function whenSignedOut(handler: () => void) {
  onSignedOut = handler
}

let onOriginMoved: (origin: string) => void = () => {}
export function whenOriginMoved(handler: (origin: string) => void) {
  onOriginMoved = handler
}

// Reads public/early.js started from the page's head, before this code had loaded.
const early: Record<string, Promise<Response | null> | undefined> = (window as { __early?: typeof early }).__early ?? {}
// After this long the page has moved on from its first load, and a fresh read is the right one.
const EARLY_MS = 10_000

// The early read of a path, once, when it worked; anything else is read again normally.
async function takeEarly(path: string) {
  const pending = early[path]
  delete early[path]
  if (!pending || performance.now() > EARLY_MS) return null
  const response = await pending
  return response?.ok ? response : null
}

export async function api<T = unknown>(path: string, { method = "GET", body, form, signal }: { method?: string; body?: unknown; form?: FormData; signal?: AbortSignal } = {}): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", headers: {}, signal }
  if (form) {
    init.body = form
  } else if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" }
    init.body = JSON.stringify(body)
  }
  const response = (method === "GET" && (await takeEarly(path))) || (await fetch(path, init))
  const text = await response.text()
  const data = text ? JSON.parse(text) : null
  if (response.status === 401 && path !== "/api/me") onSignedOut()
  if (response.status === 403 && typeof data?.origin === "string" && data.origin !== location.origin) onOriginMoved(data.origin)
  if (!response.ok) throw new ApiError(data?.error || `request failed (${response.status})`, response.status)
  return data as T
}

export const sessionPath = (session: string, rest = "") => `/api/sessions/${encodeURIComponent(session)}${rest}`

// A refresh includes the last saved row so the server can revise its turn ending.
export async function readSessionPage(session: string, since?: number) {
  const fetchPage = (from?: number) => api<OpenSession>(sessionPath(session, "?paging=row" + (from ? `&since=${from}` : "")))
  let page = await fetchPage(since)
  const messages = [...page.messages]
  let from = since ?? 0
  while (page.next && page.next > from) {
    from = page.next
    // Each continuation comes from the preceding page.
    // oxlint-disable-next-line no-await-in-loop
    page = await fetchPage(from)
    messages.push(...page.messages)
  }
  return { ...page, messages, refreshFrom: page.refreshFrom ?? refreshRow(messages) ?? since }
}

export function fileUrl(session: string, path: string, row?: number) {
  return `/api/file?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}${row ? `&row=${row}` : ""}`
}

/** The same file, sent to be saved under its own name rather than shown in place. */
export const downloadUrl = (session: string, path: string, row?: number) => `${fileUrl(session, path, row)}&download=1`

export function b64url(buffer: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function unb64url(text: string) {
  const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4))
  return Uint8Array.from(raw, c => c.charCodeAt(0))
}

// PromptInput hands attachments over as data URLs; the portal takes multipart files.
export function dataUrlToFile(url: string, name: string, type: string) {
  const comma = url.indexOf(",")
  const bytes = Uint8Array.from(atob(url.slice(comma + 1)), c => c.charCodeAt(0))
  return new File([bytes], name, { type })
}
