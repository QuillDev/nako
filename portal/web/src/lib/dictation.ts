// Local speech-to-text dictation through the portal server's embedded Hex helper.
import { ApiError, api } from "@/lib/api"
import { createCachedResource } from "@/lib/external-store"

export type DictationModel = {
  id: string
  name: string
  installed: boolean
  verified: boolean
  downloadBytes: number
  languages: string[]
  supportsLanguageDetection: boolean
}

export type DictationStatus = "idle" | "downloading" | "verifying" | "loading" | "ready" | "error"

export type DictationState = {
  available: boolean
  enabled: boolean
  model: string
  language: string
  status: DictationStatus
  progress: number | null
  error: string | null
  models?: DictationModel[]
}

const TARGET_SAMPLE_RATE = 16_000
const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]

let cachedModels: DictationModel[] | undefined

function rememberModels(next: DictationState): DictationState {
  if (next.models) {
    cachedModels = next.models
    return next
  }
  return cachedModels ? { ...next, models: cachedModels } : next
}

const resource = createCachedResource(async () => rememberModels(await api<DictationState>("/api/dictation")))

export const reloadDictation = resource.reload

/** null until the first read; false when the server has no dictation routes. */
export const useDictation = resource.use

/** Whether the composer should show the microphone button. */
export function dictationEnabled(state: DictationState | false | null): state is DictationState {
  return Boolean(state && state.available && state.enabled)
}

export async function loadDictationModels() {
  const next = rememberModels(await api<DictationState>("/api/dictation?models=1"))
  resource.publish(next)
  return next
}

export async function updateDictation(body: { enabled?: boolean; model?: string; language?: string; prepare?: boolean }) {
  const next = rememberModels(await api<DictationState>("/api/dictation", { method: "POST", body }))
  resource.publish(next)
  return next
}

export async function transcribeAudio(wav: Uint8Array, signal?: AbortSignal) {
  const response = await fetch("/api/dictation/transcribe", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "audio/wav" },
    body: wav.slice().buffer,
    signal,
  })
  if (!response.ok) {
    const text = await response.text()
    let message = `Transcription failed (${response.status})`
    try {
      const data = text ? JSON.parse(text) : null
      if (data?.error) message = String(data.error)
    } catch {
      // Non-JSON error body.
    }
    throw new ApiError(message, response.status)
  }
  return (await response.json()) as { transcript: string; durationMs: number }
}

function encodeWavPcm16(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  writeAscii(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, "WAVE")
  writeAscii(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, "data")
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
  }
  return new Uint8Array(buffer)
}

async function blobToWav16k(blob: Blob): Promise<Uint8Array> {
  const arrayBuffer = await blob.arrayBuffer()
  if (!arrayBuffer.byteLength) throw new Error("No audio recorded")
  const audioCtx = new AudioContext()
  try {
    const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0))
    const length = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE))
    const offline = new OfflineAudioContext(1, length, TARGET_SAMPLE_RATE)
    const source = offline.createBufferSource()
    source.buffer = decoded
    source.connect(offline.destination)
    source.start(0)
    const rendered = await offline.startRendering()
    return encodeWavPcm16(rendered.getChannelData(0), TARGET_SAMPLE_RATE)
  } finally {
    await audioCtx.close().catch(() => {})
  }
}

export type ActiveRecording = {
  stop: () => Promise<Uint8Array>
  cancel: () => void
}

function micErrorMessage(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") return "Microphone permission was denied"
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") return "No microphone found"
    if (error.name === "NotReadableError") return "Microphone is already in use"
  }
  return error instanceof Error ? error.message : String(error)
}

export async function startRecording(onLevel?: (level: number) => void): Promise<ActiveRecording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new Error("Microphone recording is not supported in this browser")
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
  } catch (error) {
    throw new Error(micErrorMessage(error), { cause: error })
  }

  const mimeType = MIME_TYPES.find(type => MediaRecorder.isTypeSupported(type))
  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
  const chunks: Blob[] = []
  recorder.addEventListener("dataavailable", event => {
    if (event.data.size > 0) chunks.push(event.data)
  })

  let meterCtx: AudioContext | null = null
  let rafId = 0
  if (onLevel) {
    try {
      meterCtx = new AudioContext()
      const source = meterCtx.createMediaStreamSource(stream)
      const analyser = meterCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      const samples = new Uint8Array(analyser.fftSize)
      const tick = () => {
        analyser.getByteTimeDomainData(samples)
        let sum = 0
        for (const value of samples) {
          const norm = (value - 128) / 128
          sum += norm * norm
        }
        const rms = Math.sqrt(sum / samples.length)
        onLevel(Math.min(1, rms * 4.5))
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
    } catch {
      // Meter is optional; recording still works without it.
    }
  }

  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    if (rafId) cancelAnimationFrame(rafId)
    for (const track of stream.getTracks()) track.stop()
    if (meterCtx) void meterCtx.close().catch(() => {})
  }

  recorder.start(250)

  return {
    cancel() {
      if (recorder.state !== "inactive") {
        try { recorder.stop() } catch {}
      }
      cleanup()
    },
    stop() {
      return new Promise<Uint8Array>((resolve, reject) => {
        const finalize = async () => {
          cleanup()
          try {
            const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" })
            resolve(await blobToWav16k(blob))
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        }
        if (recorder.state === "inactive") {
          void finalize()
          return
        }
        recorder.addEventListener("stop", () => void finalize(), { once: true })
        recorder.addEventListener("error", () => {
          cleanup()
          reject(new Error("Recording failed"))
        }, { once: true })
        recorder.stop()
      })
    },
  }
}
