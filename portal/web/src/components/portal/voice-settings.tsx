import { PlusIcon, Trash2Icon } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Skullet } from "@/components/ui/skeleton"
import { SearchableDropdown } from "@/components/ui/searchable-dropdown"
import { Switch } from "@/components/ui/switch"
import { putVoiceProvider, removeVoiceProvider, setActiveVoice, setVoiceSpeed, useVoice, type VoiceOption, voiceOptions, type VoiceProvider, type VoiceSettings } from "@/lib/voice"
import { Row } from "./settings"

const SAMPLE: VoiceSettings = {
  active: "sample",
  providers: [{ id: "sample", kind: "elevenlabs", secret: "ELEVENLABS_API_KEY", model: "eleven_v3_conversational", voice: "voice", voice_name: "Voice", has_key: true }],
  kinds: [{ kind: "elevenlabs", label: "ElevenLabs", secret: "ELEVENLABS_API_KEY", model: "eleven_v3_conversational" }],
  speed: 1,
}

const SPEEDS = ["1", "1.25", "1.5", "2", "2.5", "3"].map(value => ({ value, label: `${value}×` }))

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// One provider: on or off, then its model and voice, read from the provider with the stored key.
function ProviderRows({ provider, label, active, onError }: { provider: VoiceProvider; label: string; active: boolean; onError: (m: string) => void }) {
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
    <div className="flex flex-col gap-2 border-t pt-2 first:border-t-0 first:pt-0">
      <Row label={label}>
        <div className="flex items-center gap-1">
          <Switch checked={active} label={`Read aloud with ${label}`} onCheckedChange={on => run(() => setActiveVoice(on ? provider.id : null))} />
          <Button aria-label={`Remove ${label}`} className="rounded-full text-muted-foreground" size="icon-sm" variant="ghost"
            onClick={() => run(() => removeVoiceProvider(provider.id))}>
            <Trash2Icon />
          </Button>
        </div>
      </Row>
      {provider.has_key === false ? (
        <Row label="API key"><span className="text-muted-foreground text-xs">Add {provider.secret} in Secrets</span></Row>
      ) : (
        <>
          <Row label="Voice">
            <SearchableDropdown className="h-9 w-48" label="Voice" options={voices} placeholder="Choose a voice" value={provider.voice}
              onPick={voice => run(() => putVoiceProvider({ id: provider.id, kind: provider.kind, voice, voice_name: voices.find(v => v.value === voice)?.label ?? voice }))} />
          </Row>
          <Row label="Model">
            <SearchableDropdown className="h-9 w-48" label="Model" options={models} value={provider.model}
              onPick={model => run(() => putVoiceProvider({ id: provider.id, kind: provider.kind, model }))} />
          </Row>
        </>
      )}
    </div>
  )
}

// The voices replies can be read in. One provider reads at a time; the reply button shows only then.
export function VoiceSettings({ onError }: { onError: (message: string) => void }) {
  const state = useVoice()
  if (state === false) return null
  return (
    <Skullet data={state} id="settings-voice" label="Loading voice settings…" sample={SAMPLE}>
      {data => {
        const unused = data.kinds.filter(k => !data.providers.some(p => p.kind === k.kind))
        return (
          <div className="flex flex-col gap-3">
            {data.providers.map(p => (
              <ProviderRows active={data.active === p.id} key={p.id} label={data.kinds.find(k => k.kind === p.kind)?.label ?? p.kind} onError={onError} provider={p} />
            ))}
            {data.providers.length > 0 && (
              <Row label="Speed">
                <SearchableDropdown className="h-9 w-48" label="Speed" options={SPEEDS} value={String(data.speed)}
                  onPick={speed => void setVoiceSpeed(Number(speed)).catch(e => onError(message(e)))} />
              </Row>
            )}
            {unused.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {unused.map(k => (
                  <Button key={k.kind} onClick={() => void putVoiceProvider({ kind: k.kind }).catch(e => onError(message(e)))} size="sm" variant="outline">
                    <PlusIcon />Add {k.label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )
      }}
    </Skullet>
  )
}
