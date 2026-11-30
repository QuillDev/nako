// Reading replies aloud. The portal server keeps the voice providers (Settings > Voice) and the
// clips they make; this file holds the shared copy of those settings so every reply's button
// knows whether a voice is on, and makes one clip per reply on the first click.
import { useSyncExternalStore } from "react"
import { api } from "@/lib/api"

export type VoiceProvider = { id: string; kind: string; secret: string; model: string; voice: string; voice_name: string; has_key: boolean | null }
export type VoiceKind = { kind: string; label: string; secret: string; model: string }
export type VoiceSettings = { active: string | null; providers: VoiceProvider[]; kinds: VoiceKind[]; speed: number }
export type VoiceOption = { value: string; label: string }

let settings: VoiceSettings | false | null = null
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()

function publish(next: VoiceSettings | false) {
  settings = next
  for (const l of listeners) l()
}

export function reloadVoice() {
  loading = api<VoiceSettings>("/api/voice").then(publish, () => publish(settings || false))
  return loading
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!loading) void reloadVoice()
  return () => listeners.delete(listener)
}

/** null until the first read; false when the server has no voice routes. */
export const useVoice = () => useSyncExternalStore(subscribe, () => settings)

/** Whether a reply can be read aloud: a provider is on and has a voice picked. */
export function voiceReady(state: VoiceSettings | false | null) {
  if (!state || !state.active) return false
  const active = state.providers.find(p => p.id === state.active)
  return Boolean(active?.voice && active.has_key !== false)
}

async function save(path: string, body?: unknown) {
  const next = await api<VoiceSettings>(path, { method: "POST", body })
  publish(next)
  return next
}

export const putVoiceProvider = (body: Partial<VoiceProvider>) => save("/api/voice/providers", body)
export const removeVoiceProvider = (id: string) => save(`/api/voice/providers/${encodeURIComponent(id)}/remove`)
export const setActiveVoice = (active: string | null) => save("/api/voice/active", { active })
export const setVoiceSpeed = (speed: number) => save("/api/voice/speed", { speed })
export const voiceOptions = (id: string) => api<{ models: VoiceOption[]; voices: VoiceOption[] }>(`/api/voice/providers/${encodeURIComponent(id)}/options`)

/** A spoken word and when it's said: [word, start, end] in seconds. */
export type SpokenWord = [string, number, number]

/** The clip's URL for a reply and its word timings, made on the server the first time and reused after. */
export async function speak(text: string) {
  const made = await api<{ clip: string; words: SpokenWord[] }>("/api/voice/speak", { method: "POST", body: { text } })
  return { url: `/api/voice/clips/${made.clip}`, words: made.words }
}

// What the voice skips (code, tables) isn't on the path the words are matched along.
const UNSPOKEN = "pre, table, [data-streamdown='code-block'], [data-find-ignore]"
const fold = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")

/** Each spoken word's place in the shown reply, in order; null where a word isn't on screen. */
export function wordRanges(root: Element, words: SpokenWord[]): (Range | null)[] {
  const at: [Text, number][] = []
  let flat = ""
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: node => (node.parentElement?.closest(UNSPOKEN) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  })
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const text = node.data
    for (let i = 0; i < text.length; i++) {
      const folded = fold(text[i])
      for (const char of folded) {
        flat += char
        at.push([node, i])
      }
    }
  }
  let cursor = 0
  return words.map(([word]) => {
    const needle = fold(word)
    if (!needle) return null
    const found = flat.indexOf(needle, cursor)
    // A word far ahead is a different one: the voice said something the screen doesn't show.
    if (found < 0 || found - cursor > 200) return null
    cursor = found + needle.length
    const range = document.createRange()
    const [startNode, startOffset] = at[found]
    const [endNode, endOffset] = at[cursor - 1]
    range.setStart(startNode, startOffset)
    range.setEnd(endNode, endOffset + 1)
    return range
  })
}
