// `@session:<profile>/<id>` references, the form Hermes's session search tells Nako to cite a past
// chat in. Hermes Desktop draws them as links to the chat; here they become links to the chat's
// page in the portal, labelled with its title once the chat list knows it.
import { useSyncExternalStore } from "react"

// Same match as Hermes Desktop (`apps/desktop/src/lib/session-refs.ts`): a bare value or one
// fenced in backticks/quotes, not inside a word, a path or a markdown link a reply already wrote.
const SESSION_REF = /(?<![\w/])(?<!]\()@(session|group):(`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|\S+)/g
const TRAILING = /[,.;:!?)\]}]+$/
// What the portal's chat route accepts (`parseRoute`).
const SESSION_ID = /^[\w.-]+$/
// Code fences and inline code spans, which show references as typed.
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g

export const CHAT_HREF = "#/c/"
// Where a reply's `@group:` tag points; the link component draws it as the group's chip.
export const GROUP_HREF = "#/g/"

/** The chat a reference points at, or null when it isn't one the portal can open. */
export function sessionOf(value: string): string | null {
  const id = value.slice(value.indexOf("/") + 1).trim()
  return SESSION_ID.test(id) ? id : null
}

/** A chat id short enough to read, for a chat the list doesn't know the title of. */
export const shortId = (id: string) => (id.length > 10 ? `${id.slice(0, 8)}…` : id)

function linkify(text: string) {
  return text.replace(SESSION_REF, (match, kind: string, raw: string) => {
    const fenced = /^([`"']).*\1$/.test(raw) && raw.length > 1
    const value = fenced ? raw.slice(1, -1) : raw.replace(TRAILING, "")
    const session = sessionOf(value)
    if (!session) return match
    const trailing = fenced ? "" : raw.slice(value.length)
    return `[${shortId(session).replace(/[[\]\\]/g, "\\$&")}](${kind === "group" ? GROUP_HREF : CHAT_HREF}${session})${trailing}`
  })
}

/** The reply with each chat or group reference outside code turned into a markdown link to it. */
export function linkSessionRefs(text: string): string {
  if (!text.includes("@session:") && !text.includes("@group:")) return text
  return text
    .split(CODE)
    .map((part, i) => (i % 2 ? part : linkify(part)))
    .join("")
}

// Chat titles from the sidebar's list, so a link can read as the chat's name.
let titles = new Map<string, string>()
const listeners = new Set<() => void>()

export function rememberTitles(rows: { id: string; title: string }[]) {
  const next = new Map<string, string>()
  for (const row of rows) if (row.title) next.set(row.id, row.title)
  if (next.size === titles.size) {
    let same = true
    for (const [id, title] of next) {
      if (titles.get(id) !== title) {
        same = false
        break
      }
    }
    if (same) return
  }
  titles = next
  for (const listener of listeners) listener()
}

export const subscribeTitles = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const chatTitleOf = (session: string) => titles.get(session) ?? ""

/** The chat's title, or an empty string while the list doesn't have it. */
export const useChatTitle = (session: string) => useSyncExternalStore(subscribeTitles, () => chatTitleOf(session))

// Group names and colors, from the chat list (each row carries its group) and the `@` menu's read.
let groups = new Map<string, { name: string; color: string }>()
const groupListeners = new Set<() => void>()

export function rememberGroups(rows: { id: string; name: string; color: string }[]) {
  const next = new Map(groups)
  for (const row of rows) next.set(row.id, { name: row.name, color: row.color })
  if (next.size === groups.size && [...next].every(([id, g]) => groups.get(id)?.name === g.name && groups.get(id)?.color === g.color)) return
  groups = next
  for (const listener of groupListeners) listener()
}

export const subscribeGroups = (listener: () => void) => {
  groupListeners.add(listener)
  return () => { groupListeners.delete(listener) }
}

export const groupRefOf = (id: string) => groups.get(id)

/** The group's name and color, or undefined while no list has carried it. */
export const useGroupRef = (id: string) => useSyncExternalStore(subscribeGroups, () => groupRefOf(id))

// `@session:<id>` and `@group:<id>` as the `@` menu writes them into a message.
export const MENTION = /(?<![\w/])@(session|group):([\w.-]+)/g
