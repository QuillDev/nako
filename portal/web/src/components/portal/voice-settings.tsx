import { AudioLinesIcon, GaugeIcon, Loader2Icon } from "lucide-react"
import { useEffect, useState } from "react"
import { Button, SearchableDropdown, Switch } from "nakomponents"
import { type DictationModel, loadDictationModels, updateDictation, useDictation } from "@/lib/dictation"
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

function formatBytes(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`
  return ""
}

function dictationModelLabel(model: DictationModel) {
  if (model.installed) return model.name
  const size = formatBytes(model.downloadBytes)
  return size ? `${model.name} (${size})` : model.name
}

function dictationStatusText(status: string, progress: number | null) {
  if (status === "downloading") return progress !== null ? `Downloading ${Math.round(progress * 100)}%` : "Downloading…"
  if (status === "verifying") return "Verifying…"
  if (status === "loading") return "Loading…"
  return null
}

function DictationModelPicker({
  model,
  status,
  progress,
  error,
  models,
  onPick,
  onRetry,
}: {
  model: string
  status: string
  progress: number | null
  error: string | null
  models: DictationModel[]
  onPick: (id: string) => void
  onRetry: () => void
}) {
  const options = models.length
    ? models.map(m => ({ value: m.id, label: dictationModelLabel(m) }))
    : [{ value: model, label: model }]
  const statusText = dictationStatusText(status, progress)
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      {statusText && (
        <span className="inline-flex items-center gap-1 text-muted-foreground text-xs tabular-nums">
          <Loader2Icon className="size-3 animate-spin" />
          {statusText}
        </span>
      )}
      {status === "error" && (
        <>
          {error && <span className="max-w-52 truncate text-destructive text-xs" title={error}>{error}</span>}
          <Button onClick={onRetry} size="sm" variant="outline">
            Retry
          </Button>
        </>
      )}
      <SearchableDropdown className="h-8 max-w-52 text-xs" label="Dictation model" onPick={onPick} options={options} value={model} />
    </div>
  )
}

function DictationRows({ onError }: { onError: (message: string) => void }) {
  const state = useDictation()
  const busy = state !== null && state !== false && (state.status === "downloading" || state.status === "verifying" || state.status === "loading")

  useEffect(() => {
    void loadDictationModels().catch(() => {})
    if (!busy) return
    const timer = window.setInterval(() => void loadDictationModels().catch(() => {}), 600)
    return () => window.clearInterval(timer)
  }, [busy])

  if (!state || !state.available) return null

  const run = (body: { enabled?: boolean; model?: string; prepare?: boolean }) => {
    onError("")
    void updateDictation(body).catch(e => onError(message(e)))
  }

  return (
    <>
      <Row label="Dictation">
        <Switch checked={state.enabled} label="Dictation" onCheckedChange={enabled => run({ enabled })} />
      </Row>
      {state.enabled && (
        <Row label="Dictation model">
          <DictationModelPicker
            error={state.error}
            model={state.model}
            models={state.models ?? []}
            onPick={model => run({ model })}
            onRetry={() => run({ prepare: true })}
            progress={state.progress}
            status={state.status}
          />
        </Row>
      )}
    </>
  )
}

// Reading replies aloud and local Hex dictation: on or off, then the model settings.
export function VoiceRows({ onError }: { onError: (message: string) => void }) {
  const state = useVoice()
  const kind = state ? state.kinds[0] : null
  const provider = state && kind ? state.providers.find(p => p.kind === kind.kind) : undefined
  const ready = Boolean(provider?.has_key ?? kind?.has_key)
  const on = Boolean(state && provider && state.active === provider.id)
  const toggle = (next: boolean) => void (async () => {
    if (!kind) return
    if (!next) return setActiveVoice(null)
    if (!provider) return putVoiceProvider({ kind: kind.kind })
    return setActiveVoice(provider.id)
  })().catch(e => onError(message(e)))
  return (
    <>
      {state && kind && (
        <>
          <Row label="Read replies aloud">
            {ready
              ? <Switch checked={on} label="Read replies aloud" onCheckedChange={toggle} />
              : <a className="text-muted-foreground text-xs underline underline-offset-3" href="#/settings/providers">Add {kind.label} in Providers</a>}
          </Row>
          {ready && on && provider && <Row label="Voice model"><VoiceModel onError={onError} provider={provider} speed={state.speed} /></Row>}
        </>
      )}
      <DictationRows onError={onError} />
    </>
  )
}
