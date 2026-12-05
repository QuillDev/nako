import { AudioLinesIcon, GaugeIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { SearchableDropdown } from "@/components/ui/searchable-dropdown"
import { Switch } from "@/components/ui/switch"
import { putVoiceProvider, setActiveVoice, setVoiceSpeed, useVoice, type VoiceOption, voiceOptions, type VoiceProvider } from "@/lib/voice"
import { Row } from "./settings"

const SPEEDS = ["1", "1.25", "1.5", "2", "2.5", "3"].map(value => ({ value, label: `${value}×` }))

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// The voice model, with its voice and speed beside it the way effort and speed sit beside a chat model.
function VoiceModel({ provider, speed, onError }: { provider: VoiceProvider; speed: number; onError: (m: string) => void }) {
  const [options, setOptions] = useState<{ models: VoiceOption[]; voices: VoiceOption[] } | null>(null)
  useEffect(() => {
    if (!provider.has_key) return
    let live = true
    void (async () => {
      try {
        const found = await voiceOptions(provider.id)
        if (live) setOptions(found)
      } catch (e) {
        if (live) onError(message(e))
      }
    })()
    return () => { live = false }
  }, [provider.id, provider.has_key, onError])
  const run = (action: () => Promise<unknown>) => void action().catch(e => onError(message(e)))
  const voices = options?.voices ?? (provider.voice ? [{ value: provider.voice, label: provider.voice_name || provider.voice }] : [])
  const models = options?.models ?? [{ value: provider.model, label: provider.model }]
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
      <SearchableDropdown className="h-8 max-w-40 text-xs" label="Voice model" options={models} value={provider.model}
        onPick={model => run(() => putVoiceProvider({ id: provider.id, kind: provider.kind, model }))} />
      <SearchableDropdown compact className="max-w-36 gap-1.5 px-2 text-xs text-muted-foreground" label="Voice" options={voices} placeholder="Choose a voice" value={provider.voice}
        icon={<AudioLinesIcon className="size-3.5 shrink-0" />}
        onPick={voice => run(() => putVoiceProvider({ id: provider.id, kind: provider.kind, voice, voice_name: voices.find(v => v.value === voice)?.label ?? voice }))} />
      <SearchableDropdown compact className="gap-1.5 px-2 text-xs text-muted-foreground" label="Speed" options={SPEEDS} value={String(speed)}
        icon={<GaugeIcon className="size-3.5 shrink-0" />}
        onPick={next => run(() => setVoiceSpeed(Number(next)))} />
    </div>
  )
}

// Reading replies aloud for the profile shown: on or off, then the voice model and its settings.
export function VoiceRows({ onError }: { onError: (message: string) => void }) {
  const state = useVoice()
  if (!state) return null
  const kind = state.kinds[0]
  if (!kind) return null
  const provider = state.providers.find(p => p.kind === kind.kind)
  const ready = Boolean(provider?.has_key ?? kind.has_key)
  const on = Boolean(provider && state.active === provider.id)
  const toggle = (next: boolean) => void (async () => {
    if (!next) return setActiveVoice(null)
    if (!provider) return putVoiceProvider({ kind: kind.kind })
    return setActiveVoice(provider.id)
  })().catch(e => onError(message(e)))
  return (
    <>
      <Row label="Read replies aloud">
        {ready
          ? <Switch checked={on} label="Read replies aloud" onCheckedChange={toggle} />
          : <a className="text-muted-foreground text-xs underline underline-offset-3" href="#/settings/providers">Add {kind.label} in Providers</a>}
      </Row>
      {ready && on && provider && <Row label="Voice model"><VoiceModel onError={onError} provider={provider} speed={state.speed} /></Row>}
    </>
  )
}
