import iamcal from "emoji-picker-element-data/en/iamcal/data.json?url"
import { useSyncExternalStore } from "react"

// Slack's emoji names (turtle, +1, saluting_face) to the emoji. Loaded once, when a page that draws
// reactions is first imported; until then names show as written.
let names: Map<string, string> | null = null
const listeners = new Set<() => void>()

void fetch(iamcal)
  .then(res => {
    if (!res.ok) throw new Error(`emoji names: ${res.status}`)
    return res.json() as Promise<Array<{ emoji: string; shortcodes?: string[] }>>
  })
  .then(list => {
    names = new Map(list.flatMap(e => (e.shortcodes ?? []).map(code => [code, e.emoji] as const)))
    for (const listener of listeners) listener()
    return names
  })
  .catch(() => null)

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const snapshot = () => names

/** A reaction as stored (a Slack name, or Discord's emoji itself) to what to draw; custom emoji have no glyph. */
export function useEmojiNames() {
  const map = useSyncExternalStore(subscribe, snapshot)
  return (name: string) => {
    const bare = name.replace(/::skin-tone-\d$/, "")
    if (/\p{Extended_Pictographic}/u.test(bare)) return { glyph: bare, label: bare }
    return { glyph: map?.get(bare) ?? null, label: bare }
  }
}
