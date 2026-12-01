import { AlertCircleIcon, CheckIcon, ClockIcon, CopyIcon, CornerDownLeftIcon, FileIcon, ForwardIcon, ImageOffIcon, LoaderCircleIcon, LoaderIcon, PauseIcon, Volume2Icon, XIcon } from "lucide-react"
import { createContext, memo, type MouseEvent, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react"
import { useStickToBottomContext } from "use-stick-to-bottom"
import { Collapsible, CollapsibleContent, Dialog, DialogContent, DialogTitle, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "nakomponents"
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message"
import { Reasoning, ThoughtHeader } from "@/components/ai-elements/reasoning"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { Skeleton } from "@/components/ui/skeleton"
import { downloadUrl, fileUrl } from "@/lib/api"
import { copyReplyText, isHtml, isImage, splitReply, splitUserTurn } from "@/lib/media"
import { type ReplyPart, splitSecrets } from "@/lib/secrets"
import { CHAT_HREF, linkSessionRefs, MENTION, shortId, useChatTitle } from "@/lib/session-refs"
import { dayLabel, dayOf, fullTime, timeOf } from "@/lib/times"
import type { HistoryMessage, Live, MessageDelivery, Sender } from "@/lib/types"
import { speak, type SpokenWord, useVoice, voiceReady, wordRanges } from "@/lib/voice"
import { HtmlThumb, HtmlViewer } from "./html-viewer"
import { ImageViewer } from "./image-viewer"
import { PR_URL } from "@/lib/prs"
import { GroupMention, markdownComponents } from "./markdown-link"
import { PrChip } from "./pr-chip"
import { SharedSecret } from "./secrets"

const LINK_SAFETY = { enabled: false }
const ACTION_BTN = "copy-reply rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline focus-visible:outline-ring"
const FULL_DIALOG = "top-0 left-0 block h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"

type Step = { key: string; name: string; context: string; state: "done" | "running" | "failed"; summary?: string }
type Block =
  | { kind: "user"; key: string; text: string; at?: number; images?: string[]; steered?: boolean }
  | { kind: "assistant"; key: string; text: string; at?: number; reasoning?: string; label?: string; sender?: Sender; steered?: boolean }
  | { kind: "day"; key: string; at: number }
  | { kind: "tools"; key: string; steps: Step[] }
  | { kind: "note"; key: string; text: string }
  | { kind: "system"; key: string; text: string; at?: number }

export type Note = { at: number; text: string; key: string }
type Item = { url: string; name: string; path: string; download?: string }

const oneLine = (text?: string) => String(text || "").replace(/\s+/g, " ").trim()
const named = (path: string) => path.split(/[\\/]/).pop() || path
const sessionFile = (session: string, path: string): Item => ({ url: fileUrl(session, path), name: named(path), path, download: downloadUrl(session, path) })

function turnEnds(messages: HistoryMessage[]) {
  const ends: boolean[] = new Array(messages.length)
  let clear = true
  for (let i = messages.length - 1; i >= 0; i--) {
    ends[i] = clear
    const m = messages[i]
    if (m.role === "user") clear = true
    else if (m.role === "tool" || m.text.trim()) clear = false
  }
  return ends
}

function rowToBlock(m: Exclude<HistoryMessage, { role: "tool" }>, key: string, quiet: boolean): Block | null {
  const at = m.timestamp
  if (m.role === "user") {
    if (m.origin?.type === "process" || m.origin?.type === "agent") return quiet ? null : { kind: "system", key, text: m.text, at }
    if (m.origin?.type === "cron" && !m.sender) return { kind: "assistant", key, text: m.text, at, label: m.origin.id || "cron" }
    if (m.sender) return { kind: "assistant", key, text: m.text, at, sender: m.sender, steered: m.steered }
    return { kind: "user", key, text: m.text, at, images: m.images, steered: m.steered }
  }
  return { kind: "assistant", key, text: m.text, at, reasoning: quiet ? undefined : m.reasoning, label: m.label }
}

function blocks(messages: HistoryMessage[], notes: Note[] = [], quiet = false): Block[] {
  const out: Block[] = []
  const ends = quiet ? turnEnds(messages) : []
  let steps: Step[] = []
  let day: number | undefined
  const flush = () => { if (steps.length) out.push({ kind: "tools", key: `tools-${out.length}`, steps }); steps = [] }
  const notesAt = (i: number) => {
    const here = notes.filter(n => (i < messages.length ? n.at === i : n.at >= i))
    if (!here.length) return
    flush()
    for (const n of here) out.push({ kind: "note", key: n.key, text: n.text })
  }
  messages.forEach((m, i) => {
    notesAt(i)
    if (m.role === "tool") {
      if (!quiet) steps.push({ key: m.tool_call_id || String(i), name: m.name || "tool", context: oneLine(m.context), state: "done" })
      return
    }
    if (m.role === "assistant" && ((!m.text.trim() && !m.reasoning) || (quiet && (!m.text.trim() || (!m.label && !m.post && !m.ended && !ends[i]))))) return
    flush()
    const key = String(m.row_id ?? i)
    if (m.timestamp !== undefined && dayOf(m.timestamp) !== day) {
      day = dayOf(m.timestamp)
      out.push({ kind: "day", key: `day-${key}`, at: m.timestamp })
    }
    const block = rowToBlock(m, key, quiet)
    if (block) out.push(block)
  })
  notesAt(messages.length)
  flush()
  return out
}

const StopScroll = createContext<() => void>(() => {})
const Compact = createContext(false)

function StopScrollProvider({ children }: { children: ReactNode }) {
  const { stopScroll } = useStickToBottomContext()
  const latest = useRef(stopScroll)
  latest.current = stopScroll
  const [stop] = useState(() => () => latest.current())
  return <StopScroll.Provider value={stop}>{children}</StopScroll.Provider>
}

const SystemNote = memo(function SystemNote({ text, at }: { text: string; at?: number }) {
  const [open, setOpen] = useState(false)
  const [first, ...rest] = text.replace(/^\[|\]$/g, "").split("\n")
  return (
    <div className="flex flex-col gap-1 text-muted-foreground text-xs">
      <button className="flex min-w-0 items-center gap-1.5 text-left" onClick={() => setOpen(o => !o)} type="button">
        <span className="min-w-0 truncate">{first}</span>
        {at !== undefined && <span className="shrink-0">· {timeOf(at)}</span>}
      </button>
      {open && rest.length > 0 && <pre className="whitespace-pre-wrap break-words font-sans">{rest.join("\n")}</pre>}
    </div>
  )
})

const CommandNote = memo(function CommandNote({ text }: { text: string }) {
  const [invocation, ...output] = text.split("\n")
  return (
    <div className="flex flex-col gap-1 text-muted-foreground text-xs">
      <span className="font-medium text-foreground">{invocation}</span>
      {output.length > 0 && <pre className="whitespace-pre-wrap break-words font-sans text-sm">{output.join("\n")}</pre>}
    </div>
  )
})

const ToolStep = memo(function ToolStep({ step }: { step: Step }) {
  const running = step.state === "running"
  const Icon = running ? LoaderIcon : step.state === "failed" ? XIcon : CheckIcon
  return (
    <div className={`flex gap-2 text-sm ${running ? "text-foreground" : "text-muted-foreground"} fade-in-0 animate-in`}>
      <div className="relative mt-0.5"><Icon className="size-4" /><div className="-mx-px absolute top-7 bottom-0 left-1/2 w-px bg-border" /></div>
      <div className="flex-1 space-y-2 overflow-hidden">
        <div><span className="break-words"><span className="font-medium">{step.name}</span>{step.context && <span className="text-muted-foreground"> {step.context}</span>}</span></div>
        {step.summary && <div className="text-muted-foreground text-xs">{step.summary}</div>}
      </div>
    </div>
  )
})

const Steps = memo(function Steps({ steps }: { steps: Step[] }) {
  const stopScroll = useContext(StopScroll)
  return (
    <Collapsible>
      <div className="not-prose flex max-w-prose flex-col -my-2">
        <ThoughtHeader className="w-fit" onClick={stopScroll}><span className="flex-1 text-left">{`${steps.length} tool ${steps.length === 1 ? "call" : "calls"}`}</span></ThoughtHeader>
        <CollapsibleContent className="space-y-3 pt-2 overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down text-popover-foreground outline-none">
          {steps.map(step => <ToolStep key={step.key} step={step} />)}
        </CollapsibleContent>
      </div>
    </Collapsible>
  )
})

function Thumb({ item, onOpen, onBroken }: { item: Item; onOpen: () => void; onBroken: () => void }) {
  const [ready, setReady] = useState(false)
  const compact = useContext(Compact)
  return (
    <button aria-label={`Open ${item.name}`} className={compact ? "relative h-28 w-40 max-w-full cursor-zoom-in rounded-md outline-none" : "relative h-48 w-64 max-w-full cursor-zoom-in rounded-md outline-none"} onClick={onOpen} type="button">
      <img alt={item.name} className="size-full rounded-md border object-contain" loading="lazy" onError={onBroken} onLoad={() => setReady(true)} src={item.url} />
      {!ready && <Skeleton aria-label="Loading image" className="absolute inset-0" role="status" />}
    </button>
  )
}

function FullDialog({ title, open, onClose, children }: { title?: string; open: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog onOpenChange={o => !o && onClose()} open={open}>
      <DialogContent className={FULL_DIALOG} showCloseButton={false}>
        {title && <DialogTitle className="sr-only">{title}</DialogTitle>}
        {children}
      </DialogContent>
    </Dialog>
  )
}

function FileTile({ item, broken, compact, onBroken, onOpenImage, onOpenHtml }: {
  item: Item; broken: boolean; compact: boolean; onBroken: () => void; onOpenImage: () => void; onOpenHtml: () => void
}) {
  const { url, name, path } = item
  if (isImage(path)) {
    return broken
      ? <span className={`inline-flex ${compact ? "h-28 w-40" : "h-48 w-64"} max-w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-muted-foreground text-xs`}><ImageOffIcon className="size-4" />{name} is no longer on disk</span>
      : <Thumb item={item} onBroken={onBroken} onOpen={onOpenImage} />
  }
  if (isHtml(path)) {
    return broken
      ? <span className="inline-flex h-60 w-96 max-w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-muted-foreground text-xs"><FileIcon className="size-4" />{name} is no longer on disk</span>
      : <HtmlThumb item={item} onBroken={onBroken} onOpen={onOpenHtml} />
  }
  if (/\.(mp3|m4a|ogg|wav|opus|flac)$/i.test(path)) return <audio className="w-full" controls src={url} />
  if (/\.(mp4|webm|mov)$/i.test(path)) return <video className="aspect-video w-full max-w-xl rounded-md object-contain" controls src={url} />
  return <a className="inline-flex items-center gap-2 text-sm underline" download={name} href={item.download ?? url}><FileIcon className="size-4" />{name}</a>
}

function Files({ urls }: { urls: Item[] }) {
  const [broken, setBroken] = useState<Set<string>>(() => new Set())
  const [open, setOpen] = useState<number | null>(null)
  const [htmlOpen, setHtmlOpen] = useState<Item | null>(null)
  const compact = useContext(Compact)
  if (!urls.length) return null
  const pictures = urls.filter(u => isImage(u.path) && !broken.has(u.url))
  const shown = open === null ? null : pictures[Math.min(open, pictures.length - 1)]
  const step = (by: number) => setOpen(i => (i === null ? i : Math.min(pictures.length - 1, Math.max(0, i + by))))
  return (
    <div className="flex flex-wrap items-start gap-2">
      {urls.map(item => (
        <FileTile
          broken={broken.has(item.url)} compact={compact} item={item} key={item.url}
          onBroken={() => setBroken(b => new Set(b).add(item.url))}
          onOpenHtml={() => setHtmlOpen(item)} onOpenImage={() => setOpen(pictures.indexOf(item))}
        />
      ))}
      <FullDialog onClose={() => setOpen(null)} open={shown != null} title={shown?.name}>
        {shown && <ImageViewer download={shown.download} key={shown.url} name={shown.name} onNext={open! < pictures.length - 1 ? () => step(1) : undefined} onPrev={open! > 0 ? () => step(-1) : undefined} src={shown.url} />}
      </FullDialog>
      <FullDialog onClose={() => setHtmlOpen(null)} open={htmlOpen != null} title={htmlOpen?.name}>
        {htmlOpen && <HtmlViewer download={htmlOpen.download} key={htmlOpen.url} name={htmlOpen.name} src={htmlOpen.url} />}
      </FullDialog>
    </div>
  )
}

function Stamp({ at, children, state }: { at: number; children?: ReactNode; state?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip onOpenChange={setOpen} open={open}>
      <TooltipTrigger asChild>
        <button className="flex w-fit items-center gap-1 text-muted-foreground text-xs group-[.is-user]:ml-auto" data-message-state={state} onClick={e => { e.preventDefault(); setOpen(o => !o) }} type="button">
          {children}{timeOf(at)}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={6}>{fullTime(at)}</TooltipContent>
    </Tooltip>
  )
}

const Day = memo(function Day({ at }: { at: number }) {
  return <p className="flex items-center gap-3 text-muted-foreground text-xs before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">{dayLabel(at)}</p>
})

function UserStamp({ at, steered, delivery, onRetry }: { at?: number; steered?: boolean; delivery?: MessageDelivery; onRetry?: () => void }) {
  if (delivery === "sending") return <p className="ml-auto flex items-center gap-1 text-muted-foreground text-xs" data-message-state="sending"><LoaderCircleIcon aria-hidden className="size-3 animate-spin" />sending</p>
  if (delivery === "failed") {
    return (
      <button className="ml-auto flex cursor-pointer items-center gap-1 text-destructive text-xs" data-message-state="failed" onClick={onRetry} type="button">
        <AlertCircleIcon aria-hidden className="size-3" /><span>didn&apos;t send</span><span className="text-muted-foreground">· tap to resend</span>
      </button>
    )
  }
  if (delivery === "queued") {
    return at !== undefined
      ? <Stamp at={at} state="queued"><ClockIcon aria-hidden className="size-3" /><span>queued</span><span aria-hidden>·</span></Stamp>
      : <p className="ml-auto flex items-center gap-1 text-muted-foreground text-xs" data-message-state="queued"><ClockIcon aria-hidden className="size-3" />queued</p>
  }
  if (at !== undefined) {
    return <Stamp at={at}>{steered && <><CornerDownLeftIcon aria-hidden className="size-3" /><span>steered</span><span aria-hidden>·</span></>}</Stamp>
  }
  return steered ? <p className="text-muted-foreground ml-auto flex items-center gap-1 text-xs"><CornerDownLeftIcon aria-hidden className="size-3" />steered</p> : null
}

function ChatMention({ session }: { session: string }) {
  const title = useChatTitle(session)
  return <a className="font-medium text-primary underline decoration-primary/45 underline-offset-2" data-chat-link={session} href={`${CHAT_HREF}${session}`}>{title || shortId(session)}</a>
}

function Mentions({ text }: { text: string }) {
  const parts: ReactNode[] = []
  let last = 0
  for (const m of [...text.matchAll(MENTION), ...text.matchAll(PR_URL)].toSorted((a, b) => a.index - b.index)) {
    if (m.index < last) continue
    parts.push(text.slice(last, m.index))
    parts.push(m[0].startsWith("@") ? (m[1] === "group" ? <GroupMention id={m[2]} key={m.index} /> : <ChatMention key={m.index} session={m[2]} />) : <PrChip key={m.index} number={Number(m[2])} repo={m[1]} />)
    last = m.index + m[0].length
  }
  if (!parts.length) return text
  parts.push(text.slice(last))
  return <span>{parts}</span>
}

const User = memo(function User({ session, text, at, images, steered, delivery, onRetry }: {
  session: string; text: string; at?: number; images?: string[]; steered?: boolean; delivery?: MessageDelivery; onRetry?: () => void
}) {
  const compact = useContext(Compact)
  const turn = splitUserTurn(text)
  const shown = [...(images || []).map(url => ({ url, name: "image", path: "image.png" })), ...turn.images.map(path => sessionFile(session, path))]
  const failed = delivery === "failed"
  const contentClass = [
    compact ? "whitespace-pre-wrap text-[13px] group-[.is-user]:px-3 group-[.is-user]:py-2" : "whitespace-pre-wrap",
    delivery === "sending" || delivery === "queued" ? "opacity-60" : "",
    failed ? "ring-1 ring-inset ring-destructive/45 cursor-pointer" : "",
  ].filter(Boolean).join(" ")
  const retryOnBubble = failed && onRetry ? (e: MouseEvent<HTMLDivElement>) => { if (!(e.target as HTMLElement).closest("button, a")) onRetry() } : undefined
  return (
    <Message className={compact ? "gap-1" : undefined} from="user">
      <MessageContent className={contentClass} data-find-text onClick={retryOnBubble}>
        <Files urls={shown} />
        <Mentions text={turn.body} />
      </MessageContent>
      <UserStamp at={at} delivery={delivery} onRetry={onRetry} steered={steered} />
    </Message>
  )
})

function From({ sender, steered }: { sender: Sender; steered?: boolean }) {
  const title = useChatTitle(sender.session) || sender.title || "another thread"
  return (
    <p className="flex min-w-0 items-center gap-1.5 font-medium text-primary text-xs">
      <ForwardIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="shrink-0">from</span>
      <a className="min-w-0 truncate underline decoration-primary/45 underline-offset-2" data-chat-link={sender.session} href={`${CHAT_HREF}${sender.session}`}>{title}</a>
      {steered && <span className="shrink-0">· steered</span>}
      <span aria-hidden className="ml-1 h-px min-w-6 flex-1 bg-primary/35" />
    </p>
  )
}

function CopyReply({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <>
      <button aria-label={copied ? "Copied" : "Copy reply"} className={ACTION_BTN} type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          setFailed(false); setCopied(true)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(false), 1500)
        } catch { setFailed(true) }
      }}>
        {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </button>
      {failed && <span className="text-xs text-muted-foreground" role="status">Couldn’t copy. Select the reply to copy it.</span>}
    </>
  )
}

function clearReadAloud() {
  if (typeof CSS === "undefined" || !CSS.highlights) return
  CSS.highlights.delete("read-aloud")
  CSS.highlights.delete("read-aloud-ahead")
}

function highlightSpokenWord(said: { words: SpokenWord[]; ranges: (Range | null)[]; root: Element }, time: number, prevKey: string): string {
  const registry = typeof CSS !== "undefined" ? CSS.highlights : undefined
  if (!registry || typeof Highlight === "undefined") return prevKey
  let last = -1
  for (let i = 0; i < said.words.length && said.words[i][1] <= time; i++) {
    if (said.ranges[i]) last = i
  }
  const speaking = last >= 0 && time < said.words[last][2]
  const key = `${last}:${speaking}`
  if (key === prevKey) return prevKey
  const ahead = document.createRange()
  ahead.selectNodeContents(said.root)
  const reached = last >= 0 ? said.ranges[last] : null
  if (reached) ahead.setStart(reached.endContainer, reached.endOffset)
  registry.set("read-aloud-ahead", new Highlight(ahead))
  if (speaking && reached) {
    const now = new Highlight(reached)
    now.priority = 1
    registry.set("read-aloud", now)
  } else registry.delete("read-aloud")
  return key
}

function attachReadAloud(
  player: HTMLAudioElement,
  handlers: { onState: (s: "playing" | "paused") => void; onLight: (t: number) => void; onEnd: () => void; onAt: (t: number) => void; onLength: (d: number) => void },
) {
  let frame = 0
  const stop = () => { cancelAnimationFrame(frame); frame = 0 }
  const follow = () => { handlers.onLight(player.currentTime); frame = requestAnimationFrame(follow) }
  const ac = new AbortController()
  const opts = { signal: ac.signal }
  player.addEventListener("play", () => { handlers.onState("playing"); stop(); follow() }, opts)
  player.addEventListener("pause", () => { handlers.onState("paused"); stop(); handlers.onLight(player.currentTime) }, opts)
  player.addEventListener("ended", () => { handlers.onState("paused"); stop(); handlers.onEnd() }, opts)
  player.addEventListener("seeked", () => { if (player.paused && player.currentTime < player.duration) handlers.onLight(player.currentTime) }, opts)
  player.addEventListener("timeupdate", () => handlers.onAt(player.currentTime), opts)
  player.addEventListener("loadedmetadata", () => handlers.onLength(player.duration), opts)
  return () => { stop(); ac.abort() }
}

function ReadAloud({ text, speed }: { text: string; speed: number }) {
  const [state, setState] = useState<"idle" | "loading" | "playing" | "paused">("idle")
  const [failed, setFailed] = useState("")
  const [at, setAt] = useState(0)
  const [length, setLength] = useState(0)
  const audio = useRef<HTMLAudioElement | null>(null)
  const detach = useRef<(() => void) | null>(null)
  const button = useRef<HTMLButtonElement | null>(null)
  const spoken = useRef<{ words: SpokenWord[]; ranges: (Range | null)[]; root: Element } | null>(null)
  const shown = useRef("")
  const light = (time: number) => { if (spoken.current) shown.current = highlightSpokenWord(spoken.current, time, shown.current) }
  useEffect(() => () => { detach.current?.(); audio.current?.pause(); if (spoken.current) clearReadAloud() }, [])
  useEffect(() => { if (audio.current) audio.current.playbackRate = speed }, [speed])

  const click = async () => {
    if (state === "loading") return
    if (audio.current) { if (audio.current.paused) void audio.current.play(); else audio.current.pause(); return }
    setFailed(""); setState("loading")
    const player = new Audio("/silence.mp3")
    const unlocked = player.play().catch(() => undefined)
    try {
      const made = await speak(text)
      await unlocked
      const reply = button.current?.closest(".is-assistant")?.querySelector("[data-find-text]")
      spoken.current = reply ? { words: made.words, ranges: wordRanges(reply, made.words), root: reply } : null
      player.pause(); player.src = made.url; player.playbackRate = speed
      detach.current = attachReadAloud(player, {
        onState: setState, onLight: light, onAt: setAt, onLength: setLength,
        onEnd: () => { shown.current = ""; clearReadAloud() },
      })
      audio.current = player
      await player.play()
    } catch (e) {
      detach.current?.(); detach.current = null
      audio.current = null; setState("idle"); setFailed(e instanceof Error ? e.message : String(e))
    }
  }
  const label = state === "playing" ? "Pause" : state === "loading" ? "Making audio" : "Read aloud"
  return (
    <>
      <button aria-label={label} className={ACTION_BTN} onClick={() => void click()} ref={button} type="button">
        {state === "loading" ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : state === "playing" ? <PauseIcon className="size-3.5" /> : <Volume2Icon className="size-3.5" />}
      </button>
      {length > 0 && (
        <input aria-label="Seek" className="h-1 w-32 cursor-pointer accent-primary sm:w-48" max={length} min={0} step={0.1} type="range" value={at} onChange={e => {
          if (!audio.current) return
          audio.current.currentTime = Number(e.target.value)
          setAt(audio.current.currentTime)
        }} />
      )}
      {failed && <span className="text-xs text-muted-foreground" role="status">{failed}</span>}
    </>
  )
}

function AssistantFooter({ at, copyable, streaming }: { at?: number; copyable: string; streaming?: boolean }) {
  const voice = useVoice()
  const showCopy = !streaming && Boolean(copyable)
  if (at === undefined && !showCopy) return null
  return (
    <div className="flex min-h-6 items-center gap-2">
      {at !== undefined && <Stamp at={at} />}
      {showCopy && <CopyReply text={copyable} />}
      {showCopy && voiceReady(voice) && <ReadAloud speed={voice ? voice.speed : 1} text={copyable} />}
    </div>
  )
}

const Assistant = memo(function Assistant({ session, text, at, reasoning, label, sender, steered, streaming }: {
  session: string; text: string; at?: number; reasoning?: string; label?: string; sender?: Sender; steered?: boolean; streaming?: boolean
}) {
  const { body: raw, files } = useMemo(() => splitReply(text), [text])
  const parts = useMemo(() => splitSecrets(raw, streaming).map((p): ReplyPart => (p.text === undefined ? p : { text: linkSessionRefs(p.text) })), [raw, streaming])
  const body = parts.length === 1 ? (parts[0].text ?? "") : raw
  const fileItems = useMemo(() => files.map(path => sessionFile(session, path)), [session, files])
  const copyable = useMemo(() => (streaming ? "" : copyReplyText(text)), [streaming, text])
  const stopScroll = useContext(StopScroll)
  const compact = useContext(Compact)
  return (
    <Message className={compact ? "gap-1" : undefined} from="assistant">
      <MessageContent className={compact ? "w-full text-[13px]" : "w-full"} data-find-text>
        {label && <p className="text-muted-foreground text-xs">{label}</p>}
        {sender && <From sender={sender} steered={steered} />}
        <div className={sender ? "flex min-w-0 flex-col gap-2 border-primary border-l-2 pl-3.5" : "contents"}>
          {reasoning && <Reasoning isStreaming={streaming && !body} onToggle={stopScroll}>{reasoning}</Reasoning>}
          {body && parts.map((part, i) =>
            part.secret !== undefined
              ? <div data-find-ignore key={`s:${part.secret}:${i}`}><SharedSecret name={part.secret} /></div>
              : <MessageResponse components={markdownComponents} isAnimating={streaming && i === parts.length - 1} key={`t:${i}`} linkSafety={LINK_SAFETY} mode={streaming ? "streaming" : "static"}>{part.text}</MessageResponse>,
          )}
          <Files urls={fileItems} />
        </div>
      </MessageContent>
      <AssistantFooter at={at} copyable={copyable} streaming={streaming} />
    </Message>
  )
})

const HistoryBlocks = memo(function HistoryBlocks({ session, messages, notes, quiet }: { session: string; messages: HistoryMessage[]; notes?: Note[]; quiet: boolean }) {
  const shown = useMemo(() => blocks(messages, notes, quiet), [messages, notes, quiet])
  return (
    <>
      {shown.map(b =>
        b.kind === "user" ? <User at={b.at} images={b.images} key={b.key} session={session} steered={b.steered} text={b.text} />
          : b.kind === "day" ? <Day at={b.at} key={b.key} />
            : b.kind === "assistant" ? <Assistant at={b.at} key={b.key} label={b.label} reasoning={b.reasoning} sender={b.sender} session={session} steered={b.steered} text={b.text} />
              : b.kind === "note" ? <CommandNote key={b.key} text={b.text} />
                : b.kind === "system" ? <SystemNote at={b.at} key={b.key} text={b.text} />
                  : <Steps key={b.key} steps={b.steps} />,
      )}
    </>
  )
})

const LiveTail = memo(function LiveTail({ session, messages, live, running, quiet }: { session: string; messages: HistoryMessage[]; live: Live | null; running: boolean; quiet: boolean }) {
  const saved = useMemo(() => {
    const turn = messages.slice(messages.findLastIndex(m => m.role === "user") + 1)
    return new Set(turn.filter(m => m.role === "assistant").map(m => m.text.trim()))
  }, [messages])
  const written = live?.messages.filter(m => m.text.trim() && !saved.has(m.text.trim())) ?? []
  const pending = quiet ? written.filter(m => (m.after ?? 0) >= (live?.tools.length ?? 0)).slice(-1) : written
  return (
    <>
      {pending.map((m, i) => <Assistant key={m.id} session={session} streaming={running && i === pending.length - 1} text={m.text} />)}
      {!quiet && running && !pending.length && <Shimmer className="text-sm">working…</Shimmer>}
    </>
  )
})

const PendingTail = memo(function PendingTail({ session, pending, onRetry }: { session: string; pending?: HistoryMessage[]; onRetry?: (clientId: string) => void }) {
  if (!pending?.length) return null
  return (
    <>
      {pending.map((m, i) => {
        if (m.role !== "user") return null
        const id = m.client_id ?? String(m.row_id ?? i)
        return <User at={m.timestamp} delivery={m.delivery} images={m.images} key={`pending:${id}`} onRetry={m.delivery === "failed" && onRetry ? () => onRetry(id) : undefined} session={session} steered={m.steered} text={m.text} />
      })}
    </>
  )
})

export const Transcript = memo(function Transcript({ session, messages, pending, live, running, notes, quiet = false, compact = false, onRetry }: {
  session: string; messages: HistoryMessage[]; pending?: HistoryMessage[]; live: Live | null; running: boolean
  notes?: Note[]; quiet?: boolean; compact?: boolean; onRetry?: (clientId: string) => void
}) {
  return (
    <Compact.Provider value={compact}>
      <TooltipProvider delayDuration={300}>
        <StopScrollProvider>
          <HistoryBlocks messages={messages} notes={notes} quiet={quiet} session={session} />
          <LiveTail live={live} messages={messages} quiet={quiet} running={running} session={session} />
          <PendingTail onRetry={onRetry} pending={pending} session={session} />
        </StopScrollProvider>
      </TooltipProvider>
    </Compact.Provider>
  )
})
