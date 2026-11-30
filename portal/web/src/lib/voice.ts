// Reading replies aloud. The portal server keeps the voice providers (Settings > Voice) and the
// clips they make; this file holds the shared copy of those settings so every reply's button
// knows whether a voice is on, and makes one clip per reply on the first click.
import { useSyncExternalStore } from "react"
import { api } from "@/lib/api"

export type VoiceProvider = { id: string; kind: string; secret: string; model: string; voice: string; voice_name: string; has_key: boolean | null }
export type VoiceKind = { kind: string; label: string; secret: string; model: string }
export type VoiceSettings = { active: string | null; providers: VoiceProvider[]; kinds: VoiceKind[] }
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
export const voiceOptions = (id: string) => api<{ models: VoiceOption[]; voices: VoiceOption[] }>(`/api/voice/providers/${encodeURIComponent(id)}/options`)

/** The clip's URL for a reply, made on the server the first time and reused after. */
export const speak = (text: string) => api<{ clip: string }>("/api/voice/speak", { method: "POST", body: { text } }).then(r => `/api/voice/clips/${r.clip}`)
