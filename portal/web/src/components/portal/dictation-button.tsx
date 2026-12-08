import { CheckIcon, Loader2Icon, MicIcon, XIcon } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { PromptInputButton } from "@/components/ai-elements/prompt-input"
import { type ActiveRecording, dictationEnabled, reloadDictation, startRecording, transcribeAudio, useDictation } from "@/lib/dictation"

function formatElapsed(seconds: number) {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins}:${String(secs).padStart(2, "0")}`
}

type Phase = "idle" | "recording" | "transcribing"

export function DictationButton({
  disabled,
  onTranscript,
  onError,
  children,
}: {
  disabled?: boolean
  onTranscript: (text: string) => void
  onError: (message: string) => void
  children?: ReactNode
}) {
  const state = useDictation()
  const [phase, setPhase] = useState<Phase>("idle")
  const [elapsed, setElapsed] = useState(0)
  const [level, setLevel] = useState(0)
  const active = useRef<ActiveRecording | null>(null)
  const abort = useRef<AbortController | null>(null)
  const starting = useRef(false)
  const mounted = useRef(true)

  const preparing = Boolean(state && (state.status === "downloading" || state.status === "verifying" || state.status === "loading"))

  // Refresh while the model is still downloading or loading so the button enables automatically.
  useEffect(() => {
    if (!preparing) return
    const timer = window.setInterval(() => void reloadDictation(), 1000)
    return () => window.clearInterval(timer)
  }, [preparing])

  // Track recording duration while active.
  useEffect(() => {
    if (phase !== "recording") return
    const started = Date.now()
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000))
    }, 250)
    return () => window.clearInterval(timer)
  }, [phase])

  // Release mic and cancel in-flight transcription if unmounted.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      starting.current = false
      active.current?.cancel()
      active.current = null
      abort.current?.abort()
      abort.current = null
    }
  }, [])

  const cancel = useCallback(() => {
    starting.current = false
    active.current?.cancel()
    active.current = null
    abort.current?.abort()
    abort.current = null
    setLevel(0)
    setPhase("idle")
  }, [])

  // Escape cancels an active recording.
  useEffect(() => {
    if (phase !== "recording") return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        cancel()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [phase, cancel])

  const begin = useCallback(async () => {
    if (phase !== "idle" || disabled || preparing || starting.current) return
    starting.current = true
    try {
      const recording = await startRecording(nextLevel => setLevel(nextLevel))
      if (!mounted.current || !starting.current) {
        recording.cancel()
        return
      }
      active.current = recording
      setElapsed(0)
      setPhase("recording")
    } catch (error) {
      if (mounted.current) onError(error instanceof Error ? error.message : String(error))
    } finally {
      starting.current = false
    }
  }, [phase, disabled, preparing, onError])

  const finish = useCallback(async () => {
    const recording = active.current
    if (!recording) return
    active.current = null
    setLevel(0)
    setPhase("transcribing")
    const controller = new AbortController()
    abort.current = controller
    try {
      const wav = await recording.stop()
      const { transcript } = await transcribeAudio(wav, controller.signal)
      if (transcript) onTranscript(transcript)
    } catch (error) {
      if (controller.signal.aborted) return
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      if (abort.current === controller) abort.current = null
      setPhase("idle")
    }
  }, [onTranscript, onError])

  if (!dictationEnabled(state)) return <>{children}</>

  if (phase === "recording") {
    const barScale = (weight: number) => Math.max(0.28, Math.min(1, 0.28 + level * weight))
    return (
      <div className="flex items-center gap-1" data-dictation-recording>
        <PromptInputButton
          aria-label="Cancel dictation"
          className="rounded-full"
          onClick={cancel}
          size="icon-sm"
          title="Cancel dictation"
        >
          <XIcon className="size-4" />
        </PromptInputButton>
        <div
          aria-live="off"
          className="flex h-8 items-center gap-2 rounded-full border border-border/70 bg-muted/60 px-2.5 text-xs tabular-nums"
        >
          <span className="size-2 animate-pulse rounded-full bg-destructive" />
          <span>{formatElapsed(elapsed)}</span>
          <span aria-hidden className="flex h-3.5 items-center gap-0.5">
            <span className="w-0.5 rounded-full bg-foreground/65 transition-transform duration-75" style={{ height: "100%", transform: `scaleY(${barScale(0.75)})` }} />
            <span className="w-0.5 rounded-full bg-foreground/85 transition-transform duration-75" style={{ height: "100%", transform: `scaleY(${barScale(1.15)})` }} />
            <span className="w-0.5 rounded-full bg-foreground/65 transition-transform duration-75" style={{ height: "100%", transform: `scaleY(${barScale(0.85)})` }} />
          </span>
        </div>
        <PromptInputButton
          aria-label="Finish dictation"
          className="rounded-full"
          onClick={() => void finish()}
          size="icon-sm"
          title="Finish dictation"
          variant="default"
        >
          <CheckIcon className="size-4" />
        </PromptInputButton>
      </div>
    )
  }

  if (phase === "transcribing") {
    return (
      <>
        <PromptInputButton
          aria-label="Transcribing dictation"
          className="rounded-full"
          disabled
          size="icon-sm"
          title="Transcribing…"
        >
          <Loader2Icon className="size-4 animate-spin" />
        </PromptInputButton>
        {children}
      </>
    )
  }

  return (
    <>
      <PromptInputButton
        aria-label={preparing ? "Preparing dictation model" : "Dictate"}
        className="rounded-full"
        disabled={disabled || preparing}
        onClick={() => void begin()}
        size="icon-sm"
        title={preparing ? "Preparing dictation model…" : "Dictate"}
      >
        {preparing ? <Loader2Icon className="size-4 animate-spin" /> : <MicIcon className="size-4" />}
      </PromptInputButton>
      {children}
    </>
  )
}
