import { AlertCircleIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, ClockIcon, CopyIcon, CornerDownLeftIcon, FileIcon, ForwardIcon, HammerIcon, ImageOffIcon, LoaderCircleIcon, LoaderIcon, PauseIcon, ThumbsDownIcon, ThumbsUpIcon, Volume2Icon, XIcon } from "lucide-react"
import { createContext, memo, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { useStickToBottomContext } from "use-stick-to-bottom"
import { ChainOfThought, ChainOfThoughtContent, ChainOfThoughtHeader, ChainOfThoughtStep } from "@/components/ai-elements/chain-of-thought"
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message"
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { api, downloadUrl, fileUrl } from "@/lib/api"
import { SharedSecret } from "./secrets"
import { GroupMention, markdownComponents, ReplyPrs } from "./markdown-link"
import { copyReplyText, isHtml, isImage, splitReply, splitUserTurn } from "@/lib/media"
import { type ReplyPart, splitSecrets } from "@/lib/secrets"
import { speak, type SpokenWord, useVoice, voiceReady, wordRanges } from "@/lib/voice"
import { CHAT_HREF, linkSessionRefs, MENTION, shortId, useChatTitle } from "@/lib/session-refs"
import { PrChip } from "./pr-chip"
import { collectPrs, PR_URL, prOf, rememberPr, type PrRepos } from "@/lib/pr-refs"
import { dayLabel, dayOf, fullTime, timeOf } from "@/lib/times"
import type { HistoryMessage, Live, MessageDelivery, PullLink, Sender } from "@/lib/types"

import { HtmlThumb, HtmlViewer } from "./html-viewer"
import { ImageViewer } from "./image-viewer"

const LINK_SAFETY = { enabled: false }

type Step = { key: string; name: string; context: string; state: "done" | "running" | "failed"; summary?: string }

type Block =
  | { kind: "user"; key: string; rowId?: number; text: string; at?: number; images?: string[]; steered?: boolean }
  | { kind: "assistant"; key: string; text: string; at?: number; reasoning?: string; label?: string; sender?: Sender; steered?: boolean; rowId?: number }
  | { kind: "day"; key: string; at: number }
  | { kind: "tools"; key: string; steps: Step[] }
  | { kind: "note"; key: string; text: string }
  | { kind: "system"; key: string; text: string; at?: number }
  | { kind: "handoff"; key: string; note: string }

// A command's output, placed after the message it followed (`at` counts from messages[0]).
export type Note = { at: number; text: string; key: string }

function blocks(messages: HistoryMessage[], notes: Note[] = []): Block[] {
  const out: Block[] = []
  let steps: Step[] = []
  let day: number | undefined
  const flush = () => {
    if (steps.length) out.push({ kind: "tools", key: `tools-${out.length}`, steps })
    steps = []
  }
  const notesAt = (i: number) => {
    const here = notes.filter(n => (i < messages.length ? n.at === i : n.at >= i))
    if (!here.length) return
    flush()
    for (const n of here) out.push({ kind: "note", key: n.key, text: n.text })
  }
  messages.forEach((m, i) => {
    notesAt(i)
    if (m.role === "tool") {
      steps.push({ key: m.tool_call_id || String(i), name: m.name || "tool", context: oneLine(m.context), state: "done" })
      return
    }
    if (m.role === "assistant" && !m.text.trim() && !m.reasoning) return
    flush()
    const key = String(m.row_id ?? i)
    const at = m.timestamp
    // A line where a new day starts.
    if (at !== undefined && dayOf(at) !== day) {
      day = dayOf(at)
      out.push({ kind: "day", key: `day-${key}`, at })
    }
    // Another thread's message is Nako's own words, so it reads as hers, under that thread's name.
    // A background job's notice or Nako's own nudge isn't the person talking: a quiet line, not their bubble.
    // Where a handed-off thread starts: a divider back to the thread before it, with Nako's note folded.
    if (m.role === "user" && m.origin?.type === "handoff") {
      out.push({ kind: "handoff", key, note: m.text })
      return
    }
    if (m.role === "user" && (m.origin?.type === "process" || m.origin?.type === "agent")) {
      out.push({ kind: "system", key, text: m.text, at })
      return
    }
    if (m.role === "user" && m.origin?.type === "cron" && !m.sender) out.push({ kind: "assistant", key, text: m.text, at, label: m.origin.id || "cron" })
    else if (m.role === "user" && m.sender) out.push({ kind: "assistant", key, text: m.text, at, sender: m.sender, steered: m.steered })
    else out.push(m.role === "user" ? { kind: "user", key, rowId: typeof m.row_id === "number" ? m.row_id : undefined, text: m.text, at, images: m.images, steered: m.steered } : { kind: "assistant", key, text: m.text, at, reasoning: m.reasoning, label: m.label, rowId: typeof m.row_id === "number" ? m.row_id : undefined })
  })
  notesAt(messages.length)
  flush()
  return out
}

// Stops following the bottom while a disclosure opens, so its header stays under the finger. The
// scroller's own context changes as it scrolls; keeping the subscription in this tiny wrapper
// prevents scroll updates from re-rendering the transcript rows below it.
const StopScroll = createContext<() => void>(() => {})
// Compact: tighter typography and thumbnail sizing when Transcript is embedded in a mini chat.
const Compact = createContext(false)
const SessionPrs = createContext<PrRepos | null>(null)

function StopScrollProvider({ children }: { children: ReactNode }) {
  const { stopScroll } = useStickToBottomContext()
  const latest = useRef(stopScroll)
  latest.current = stopScroll
  const [stop] = useState(() => () => latest.current())
  return <StopScroll.Provider value={stop}>{children}</StopScroll.Provider>
}

// Shown in the chat like Desktop's command lines: the invocation, then what it printed.
// A message the agent fed itself (a job finished, a restart): its first line, the rest on click.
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

// The earlier thread sits right above in the same scroll, so the line is a marker, not a link.
const HandoffDivider = memo(function HandoffDivider({ note }: { note: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="flex flex-col gap-2 text-muted-foreground text-xs" data-handoff>
      <p className="flex items-center gap-3 before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">new thread</p>
      <button className="flex items-center gap-1.5 self-start" onClick={() => setOpen(o => !o)} type="button">
        {open ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
        handoff note
      </button>
      {open && <div className="border-border border-l-2 pl-3 text-sm"><MessageResponse>{note}</MessageResponse></div>}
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

function oneLine(text?: string) {
  return String(text || "").replace(/\s+/g, " ").trim()
}

const Steps = memo(function Steps({ steps }: { steps: Step[] }) {
  const stopScroll = useContext(StopScroll)
  const label = `${steps.length} tool ${steps.length === 1 ? "call" : "calls"}`
  return (
    <ChainOfThought className="-my-2" defaultOpen={false}>
      <ChainOfThoughtHeader className="w-fit" icon={HammerIcon} onClick={stopScroll}>{label}</ChainOfThoughtHeader>
      <ChainOfThoughtContent>
        {steps.map(s => (
          <ChainOfThoughtStep
            description={s.summary}
            icon={s.state === "running" ? LoaderIcon : s.state === "failed" ? XIcon : CheckIcon}
            key={s.key}
            label={
              <span className="break-words">
                <span className="font-medium">{s.name}</span>
                {s.context && <span className="text-muted-foreground"> {s.context}</span>}
              </span>
            }
            status={s.state === "running" ? "active" : "complete"}
          />
        ))}
      </ChainOfThoughtContent>
    </ChainOfThought>
  )
})

// `download` is missing for a picture that is still being sent: it isn't on the server yet.
type Item = { url: string; name: string; path: string; download?: string }

function Thumb({ item, onOpen, onBroken }: { item: Item; onOpen: () => void; onBroken: () => void }) {
  const [ready, setReady] = useState(false)
  const compact = useContext(Compact)
  return (
    <button aria-label={`Open ${item.name}`} className={compact ? "relative h-28 w-40 max-w-full cursor-zoom-in rounded-md outline-none" : "relative h-48 w-64 max-w-full cursor-zoom-in rounded-md outline-none"} onClick={onOpen} type="button">
      <img alt={item.name} className="size-full rounded-md border object-contain" loading="lazy" onLoad={() => setReady(true)} onError={onBroken} src={item.url} />
      {!ready && <Skeleton role="status" aria-label="Loading image" className="absolute inset-0" />}
    </button>
  )
}

function Files({ urls }: { urls: Item[] }) {
  const [broken, setBroken] = useState<Set<string>>(() => new Set())
  const [open, setOpen] = useState<number | null>(null)
  const [htmlOpen, setHtmlOpen] = useState<Item | null>(null)
  const compact = useContext(Compact)
  if (!urls.length) return null
  // One viewer per message: swiping and the arrows move between this message's images that still load.
  const pictures = urls.filter(u => isImage(u.path) && !broken.has(u.url))
  const shown = open === null ? null : pictures[Math.min(open, pictures.length - 1)]
  const step = (by: number) => setOpen(i => (i === null ? i : Math.min(pictures.length - 1, Math.max(0, i + by))))
  return (
    <div className="flex flex-wrap items-start gap-2">
      {urls.map(item => {
        const { url, name, path } = item
        if (isImage(path)) {
          if (broken.has(url))
            return (
              <span className={`inline-flex ${compact ? "h-28 w-40" : "h-48 w-64"} max-w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-muted-foreground text-xs`} key={url}>
                <ImageOffIcon className="size-4" />
                {name} is no longer on disk
              </span>
            )
          return <Thumb item={item} key={url} onBroken={() => setBroken(b => new Set(b).add(url))} onOpen={() => setOpen(pictures.indexOf(item))} />
        }
        if (isHtml(path)) {
          if (broken.has(url))
            return (
              <span className="inline-flex h-60 w-96 max-w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-muted-foreground text-xs" key={url}>
                <FileIcon className="size-4" />
                {name} is no longer on disk
              </span>
            )
          return <HtmlThumb item={item} key={url} onBroken={() => setBroken(b => new Set(b).add(url))} onOpen={() => setHtmlOpen(item)} />
        }
        if (/\.(mp3|m4a|ogg|wav|opus|flac)$/i.test(path)) return <audio className="w-full" controls key={url} src={url} />
        if (/\.(mp4|webm|mov)$/i.test(path)) return <video className="aspect-video w-full max-w-xl rounded-md object-contain" controls key={url} src={url} />
        return (
          <a className="inline-flex items-center gap-2 text-sm underline" download={name} href={item.download ?? url} key={url}>
            <FileIcon className="size-4" />
            {name}
          </a>
        )
      })}
      <Dialog onOpenChange={o => !o && setOpen(null)} open={shown != null}>
        <DialogContent
          className="top-0 left-0 block h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
          showCloseButton={false}
        >
          {shown && (
            <>
              <DialogTitle className="sr-only">{shown.name}</DialogTitle>
              <ImageViewer
                download={shown.download}
                key={shown.url}
                name={shown.name}
                onNext={open! < pictures.length - 1 ? () => step(1) : undefined}
                onPrev={open! > 0 ? () => step(-1) : undefined}
                src={shown.url}
              />
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog onOpenChange={o => !o && setHtmlOpen(null)} open={htmlOpen != null}>
        <DialogContent
          className="top-0 left-0 block h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
          showCloseButton={false}
        >
          {htmlOpen && (
            <>
              <DialogTitle className="sr-only">{htmlOpen.name}</DialogTitle>
              <HtmlViewer download={htmlOpen.download} key={htmlOpen.url} name={htmlOpen.name} src={htmlOpen.url} />
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

const named = (path: string) => path.split(/[\\/]/).pop() || path

const sessionFile = (session: string, path: string, row?: number): Item => ({ url: fileUrl(session, path, row), name: named(path), path, download: downloadUrl(session, path, row) })

// The time under a message; hovering (or tapping, on a phone) shows the day too, beside it so
// it covers no text. Shares the single TooltipProvider mounted by Transcript.
function Stamp({ at, children, state }: { at: number; children?: ReactNode; state?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip onOpenChange={setOpen} open={open}>
      <TooltipTrigger asChild>
        <button
          className="flex w-fit items-center gap-1 text-muted-foreground text-xs group-[.is-user]:ml-auto"
          data-message-state={state}
          onClick={e => {
            e.preventDefault()
            setOpen(o => !o)
          }}
          type="button"
        >
          {children}
          {timeOf(at)}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={6}>{fullTime(at)}</TooltipContent>
    </Tooltip>
  )
}

const Day = memo(function Day({ at }: { at: number }) {
  return (
    <p className="flex items-center gap-3 text-muted-foreground text-xs before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">{dayLabel(at)}</p>
  )
})

function UserStamp({ at, steered, delivery, onRetry }: { at?: number; steered?: boolean; delivery?: MessageDelivery; onRetry?: () => void }) {
  if (delivery === "sending") {
    return (
      <p className="ml-auto flex items-center gap-1 text-muted-foreground text-xs" data-message-state="sending">
        <LoaderCircleIcon aria-hidden className="size-3 animate-spin" />
        sending
      </p>
    )
  }
  if (delivery === "failed") {
    return (
      <button
        className="ml-auto flex cursor-pointer items-center gap-1 text-destructive text-xs"
        data-message-state="failed"
        onClick={onRetry}
        type="button"
      >
        <AlertCircleIcon aria-hidden className="size-3" />
        <span>didn&apos;t send</span>
        <span className="text-muted-foreground">· tap to resend</span>
      </button>
    )
  }
  if (delivery === "queued") {
    if (at !== undefined) {
      return (
        <Stamp at={at} state="queued">
          <ClockIcon aria-hidden className="size-3" />
          <span>queued</span>
          <span aria-hidden>·</span>
        </Stamp>
      )
    }
    return (
      <p className="ml-auto flex items-center gap-1 text-muted-foreground text-xs" data-message-state="queued">
        <ClockIcon aria-hidden className="size-3" />
        queued
      </p>
    )
  }
  if (at !== undefined) {
    return (
      <Stamp at={at}>
        {steered && (
          <>
            <CornerDownLeftIcon aria-hidden className="size-3" />
            <span>steered</span>
            <span aria-hidden>·</span>
          </>
        )}
      </Stamp>
    )
  }
  if (!steered) return null
  return (
    <p className="text-muted-foreground ml-auto flex items-center gap-1 text-xs">
      <CornerDownLeftIcon aria-hidden className="size-3" />
      steered
    </p>
  )
}

const User = memo(function User({
  session,
  rowId,
  text,
  at,
  images,
  steered,
  delivery,
  onRetry,
}: {
  session: string
  text: string
  at?: number
  images?: string[]
  steered?: boolean
  delivery?: MessageDelivery
  onRetry?: () => void
  rowId?: number
}) {
  const compact = useContext(Compact)
  const turn = splitUserTurn(text)
  const shown = [...(images || []).map(url => ({ url, name: "image", path: "image.png" })), ...turn.images.map(path => sessionFile(session, path, rowId))]
  const dimmed = delivery === "sending" || delivery === "queued"
  const failed = delivery === "failed"
  const contentClass = [
    compact ? "whitespace-pre-wrap text-[13px] group-[.is-user]:px-3 group-[.is-user]:py-2" : "whitespace-pre-wrap",
    dimmed ? "opacity-60" : "",
    failed ? "ring-1 ring-inset ring-destructive/45 cursor-pointer" : "",
  ].filter(Boolean).join(" ")
  const retryOnBubble = failed && onRetry ? (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, a")) return
    onRetry()
  } : undefined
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

// What you typed, with each `@` tag drawn as the chat or group it points at and each PR address as its chip.
function Mentions({ text }: { text: string }) {
  const parts: ReactNode[] = []
  let last = 0
  const found = [...text.matchAll(MENTION), ...text.matchAll(PR_URL)].toSorted((a, b) => a.index - b.index)
  for (const m of found) {
    if (m.index < last) continue
    parts.push(text.slice(last, m.index))
    if (m[0].startsWith("@")) parts.push(m[1] === "group" ? <GroupMention id={m[2]} key={m.index} /> : <ChatMention key={m.index} session={m[2]} />)
    else parts.push(<PrChip key={m.index} number={Number(m[2])} repo={m[1]} />)
    last = m.index + m[0].length
  }
  if (!parts.length) return text
  parts.push(text.slice(last))
  // One span, so the bubble's column layout keeps the tags inline with the words around them.
  return <span>{parts}</span>
}

function ChatMention({ session }: { session: string }) {
  const title = useChatTitle(session)
  return (
    <a className="font-medium text-primary underline decoration-primary/45 underline-offset-2" data-chat-link={session} href={`${CHAT_HREF}${session}`}>
      {title || shortId(session)}
    </a>
  )
}

// Which thread a message came from, as a break in the chat that links to it; the chat list's
// title once it has one. The message under it carries a pink rule down its side.
function From({ sender, steered }: { sender: Sender; steered?: boolean }) {
  const title = useChatTitle(sender.session) || sender.title || "another thread"
  return (
    <p className="flex min-w-0 items-center gap-1.5 font-medium text-primary text-xs">
      <ForwardIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="shrink-0">from</span>
      <a className="min-w-0 truncate underline decoration-primary/45 underline-offset-2" data-chat-link={sender.session} href={`${CHAT_HREF}${sender.session}`}>
        {title}
      </a>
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
  return <>
    <button type="button" className="copy-reply rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline focus-visible:outline-ring" aria-label={copied ? "Copied" : "Copy reply"} onClick={async () => {
      try {
        await navigator.clipboard.writeText(text)
        setFailed(false)
        setCopied(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 1500)
      } catch { setFailed(true) }
    }}>
      {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </button>
    {failed && <span role="status" className="text-xs text-muted-foreground">Couldn’t copy. Select the reply to copy it.</span>}
  </>
}

// Your thumbs in this chat by reply row, and how to change one. Null where votes aren't kept
// (a mini chat, or a Nako from before votes).
type Votes = { mine: Record<string, number>; set: (row: number, vote: number) => void }
const VotesContext = createContext<Votes | null>(null)

function useChatVotes(session: string, on: boolean): Votes | null {
  // Kept with the chat it was read for, so another chat never shows this one's thumbs.
  const [state, setState] = useState<{ session: string; mine: Record<string, number> } | null>(null)
  useEffect(() => {
    if (!on) return
    const controller = new AbortController()
    api<Record<string, number>>(`/api/sessions/${session}/votes`, { signal: controller.signal }).then(mine => setState({ session, mine }), () => {})
    return () => controller.abort()
  }, [session, on])
  // The vote shown before a click, so a failed save puts it back.
  const shown = useRef(state)
  useEffect(() => { shown.current = state }, [state])
  const set = useCallback((row: number, vote: number) => {
    const current = shown.current
    const before = current?.session === session ? current.mine[row] ?? 0 : 0
    const change = (value: number) => setState(old => (old?.session === session ? { session, mine: { ...old.mine, [row]: value } } : old))
    change(vote)
    api(`/api/sessions/${session}/votes`, { method: "POST", body: { row_id: row, vote } }).catch(() => change(before))
  }, [session])
  const mine = on && state?.session === session ? state.mine : null
  return useMemo(() => (mine ? { mine, set } : null), [mine, set])
}

function VoteButtons({ row }: { row: number }) {
  const votes = useContext(VotesContext)
  if (!votes) return null
  const mine = votes.mine[row] ?? 0
  const button = (vote: 1 | -1, label: string, Icon: typeof ThumbsUpIcon) => (
    <button
      type="button"
      aria-label={label}
      aria-pressed={mine === vote}
      className="copy-reply rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground aria-pressed:opacity-100 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-ring"
      onClick={() => votes.set(row, mine === vote ? 0 : vote)}
    >
      <Icon className="size-3.5" />
    </button>
  )
  return <>{button(1, "Good reply", ThumbsUpIcon)}{button(-1, "Bad reply", ThumbsDownIcon)}</>
}

// Read a reply aloud in the profile's voice (Settings > Model & profile). The first click makes the clip on the
// server (kept there, so later plays cost nothing); after that the button plays and pauses it.
// Clear the reading marks: on unmount, and when a clip finishes.
function clearReadAloud() {
  if (typeof CSS === "undefined" || !CSS.highlights) return
  CSS.highlights.delete("read-aloud")
  CSS.highlights.delete("read-aloud-ahead")
}

function ReadAloud({ text, speed }: { text: string; speed: number }) {
  const [state, setState] = useState<"idle" | "loading" | "playing" | "paused">("idle")
  const [failed, setFailed] = useState("")
  const [at, setAt] = useState(0)
  const [length, setLength] = useState(0)
  const audio = useRef<HTMLAudioElement | null>(null)
  const button = useRef<HTMLButtonElement | null>(null)
  const spoken = useRef<{ words: SpokenWord[]; ranges: (Range | null)[]; root: Element } | null>(null)
  const shown = useRef("")
  const clear = () => {
    shown.current = ""
    clearReadAloud()
  }
  // Ends the player's listeners and frame loop on unmount.
  const mounted = useRef<AbortController | null>(null)
  useEffect(() => {
    const life = new AbortController()
    mounted.current = life
    return () => { life.abort(); audio.current?.pause(); if (spoken.current) clearReadAloud() }
  }, [])
  // A speed changed in Settings applies to a clip that's already playing too.
  useEffect(() => { if (audio.current) audio.current.playbackRate = speed }, [speed])
  // While she reads: the word being said is lit, and everything after it is greyed out, so the
  // reply fills in as she moves through it. Paused keeps the marks, so you can see where she is.
  const light = (time: number) => {
    const registry = typeof CSS !== "undefined" ? CSS.highlights : undefined
    const said = spoken.current
    if (!registry || typeof Highlight === "undefined" || !said) return
    let last = -1
    for (let i = 0; i < said.words.length; i++) {
      if (said.words[i][1] > time) break
      if (said.ranges[i]) last = i
    }
    const speaking = last >= 0 && time < said.words[last][2]
    const key = `${last}:${speaking}`
    if (key === shown.current) return
    shown.current = key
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
  }
  const click = async () => {
    if (state === "loading") return
    if (audio.current) {
      if (audio.current.paused) void audio.current.play()
      else audio.current.pause()
      return
    }
    setFailed("")
    setState("loading")
    // Phones only let audio start from a tap, and making the clip outlasts the tap. So the player
    // starts here, on a moment of silence, and the same player then takes the clip.
    const player = new Audio("/silence.mp3")
    const unlocked = player.play().catch(() => undefined)
    try {
      const made = await speak(text)
      await unlocked
      const signal = mounted.current?.signal
      if (!signal || signal.aborted) return
      const reply = button.current?.closest(".is-assistant")?.querySelector("[data-find-text]")
      spoken.current = reply ? { words: made.words, ranges: wordRanges(reply, made.words), root: reply } : null
      player.pause()
      player.src = made.url
      player.playbackRate = speed
      // timeupdate fires a few times a second; a frame loop keeps the lit word on the beat.
      let frame = 0
      const follow = () => { if (signal.aborted) return; light(player.currentTime); frame = requestAnimationFrame(follow) }
      player.addEventListener("play", () => { setState("playing"); cancelAnimationFrame(frame); follow() }, { signal })
      player.addEventListener("pause", () => { setState("paused"); cancelAnimationFrame(frame); light(player.currentTime) }, { signal })
      player.addEventListener("ended", () => { setState("paused"); clear() }, { signal })
      player.addEventListener("seeked", () => { if (player.paused && player.currentTime < player.duration) light(player.currentTime) }, { signal })
      player.addEventListener("timeupdate", () => setAt(player.currentTime), { signal })
      player.addEventListener("loadedmetadata", () => setLength(player.duration), { signal })
      audio.current = player
      await player.play()
    } catch (e) {
      audio.current = null
      setState("idle")
      setFailed(e instanceof Error ? e.message : String(e))
    }
  }
  const label = state === "playing" ? "Pause" : state === "loading" ? "Making audio" : "Read aloud"
  return <>
    <button ref={button} type="button" className="copy-reply rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline focus-visible:outline-ring" aria-label={label} onClick={() => void click()}>
      {state === "loading" ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : state === "playing" ? <PauseIcon className="size-3.5" /> : <Volume2Icon className="size-3.5" />}
    </button>
    {length > 0 && (
      <input
        aria-label="Seek"
        className="h-1 w-32 cursor-pointer accent-primary sm:w-48"
        max={length}
        min={0}
        onChange={e => {
          if (!audio.current) return
          audio.current.currentTime = Number(e.target.value)
          setAt(audio.current.currentTime)
        }}
        step={0.1}
        type="range"
        value={at}
      />
    )}
    {failed && <span role="status" className="text-xs text-muted-foreground">{failed}</span>}
  </>
}

function assistantCompactClasses(compact: boolean) {
  return compact
    ? { message: "gap-1", content: "w-full text-[13px]" }
    : { message: undefined, content: "w-full" }
}

const Assistant = memo(function Assistant({
  session,
  text,
  at,
  reasoning,
  label,
  sender,
  steered,
  streaming,
  rowId,
}: { session: string; text: string; at?: number; reasoning?: string; label?: string; sender?: Sender; steered?: boolean; streaming?: boolean; rowId?: number }) {
  const { body: raw, files } = useMemo(() => splitReply(text), [text])
  // A shared secret's card sits where its SECRET: line was, between the text around it.
  const parts = useMemo(() => splitSecrets(raw, streaming).map((p): ReplyPart => (p.text === undefined ? p : { text: linkSessionRefs(p.text) })), [raw, streaming])
  const body = parts.length === 1 ? (parts[0].text ?? "") : raw
  const sessionPrs = useContext(SessionPrs)
  const localPrs = useMemo(() => {
    const known: PrRepos = new Map()
    for (const part of parts) if (part.text) collectPrs(known, part.text)
    return known
  }, [parts])
  // If the reply names the repo, prefer it to context elsewhere in the session.
  const replyPrs = useMemo(() => localPrs.size ? new Map([...(sessionPrs ?? []), ...localPrs]) : sessionPrs, [localPrs, sessionPrs])
  const fileItems = useMemo(() => files.map(path => sessionFile(session, path, rowId)), [session, files, rowId])
  const copyable = useMemo(() => (streaming ? "" : copyReplyText(text)), [streaming, text])
  const voice = useVoice()
  const canRead = voiceReady(voice)
  const readSpeed = voice ? voice.speed : 1
  const stopScroll = useContext(StopScroll)
  const cls = assistantCompactClasses(useContext(Compact))
  return (
    <Message className={cls.message} from="assistant">
      <MessageContent className={cls.content} data-find-text>
        {label && <p className="text-muted-foreground text-xs">{label}</p>}
        {sender && <From sender={sender} steered={steered} />}
        {/* Another thread's message: a pink rule down its side, however long it runs. */}
        <div className={sender ? "flex min-w-0 flex-col gap-2 border-primary border-l-2 pl-3.5" : "contents"}>
          {reasoning && (
            <Reasoning defaultOpen={false} isStreaming={streaming && !body}>
              <ReasoningTrigger onClick={stopScroll} />
              <ReasoningContent>{reasoning}</ReasoningContent>
            </Reasoning>
          )}
          <ReplyPrs.Provider value={replyPrs}>
            {body &&
              parts.map((part, i) =>
                part.secret !== undefined ? (
                  <div data-find-ignore key={`${i}:${part.secret}`}><SharedSecret name={part.secret} /></div>
                ) : (
                  <MessageResponse
                    components={markdownComponents}
                    inlinePrs
                    isAnimating={streaming && i === parts.length - 1}
                    key={i}
                    linkSafety={LINK_SAFETY}
                    mode={streaming ? "streaming" : "static"}
                  >
                    {part.text}
                  </MessageResponse>
                ),
              )}
          </ReplyPrs.Provider>
          <Files urls={fileItems} />
        </div>
      </MessageContent>
      {(at !== undefined || (!streaming && copyable)) && <div className="flex min-h-6 items-center gap-2">
        {at !== undefined && <Stamp at={at} />}
        {!streaming && copyable && <CopyReply text={copyable} />}
        {!streaming && copyable && canRead && <ReadAloud speed={readSpeed} text={copyable} />}
        {!streaming && rowId !== undefined && <VoteButtons row={rowId} />}
      </div>}
    </Message>
  )
})

// Historical turns stay untouched while live streaming chunks arrive below them.
const HistoryBlocks = memo(function HistoryBlocks({
  session,
  messages,
  notes,
}: { session: string; messages: HistoryMessage[]; notes?: Note[] }) {
  const shown = useMemo(() => blocks(messages, notes), [messages, notes])
  return (
    <>
      {shown.map(b =>
        b.kind === "user" ? (
          <User rowId={b.rowId} at={b.at} images={b.images} key={b.key} session={session} steered={b.steered} text={b.text} />
        ) : b.kind === "day" ? (
          <Day at={b.at} key={b.key} />
        ) : b.kind === "assistant" ? (
          <Assistant at={b.at} key={b.key} label={b.label} reasoning={b.reasoning} rowId={b.rowId} sender={b.sender} session={session} steered={b.steered} text={b.text} />
        ) : b.kind === "note" ? (
          <CommandNote key={b.key} text={b.text} />
        ) : b.kind === "system" ? (
          <SystemNote at={b.at} key={b.key} text={b.text} />
        ) : b.kind === "handoff" ? (
          <HandoffDivider key={b.key} note={b.note} />
        ) : (
          <Steps key={b.key} steps={b.steps} />
        ),
      )}
    </>
  )
})

const LiveTail = memo(function LiveTail({
  session,
  messages,
  live,
  running,
}: { session: string; messages: HistoryMessage[]; live: Live | null; running: boolean }) {
  // A message the turn already saved is in the transcript; a chat reread mid-turn has both.
  const saved = useMemo(() => {
    const turn = messages.slice(messages.findLastIndex(m => m.role === "user") + 1)
    return new Set(turn.filter(m => m.role === "assistant").map(m => m.text.trim()))
  }, [messages])
  const savedTools = useMemo(() => new Set(messages.flatMap(m => (m.role === "tool" && m.tool_call_id ? [m.tool_call_id] : []))), [messages])
  const written = live?.messages.filter(m => m.text.trim() && !saved.has(m.text.trim())) ?? []
  const pending = written
  // Each message sits after the tool calls she had started when she wrote it.
  const tools = live?.tools ?? []
  const stepsBetween = (from: number, to: number): Step[] =>
    tools.slice(from, to).filter(t => !savedTools.has(t.id)).map((t, i) => ({ key: t.id || String(from + i), name: t.name, context: oneLine(t.context), state: t.state }))
  let shownTools = 0
  const rows: ReactNode[] = []
  pending.forEach((m, i) => {
    const upTo = Math.max(shownTools, Math.min(m.after ?? 0, tools.length))
    const steps = stepsBetween(shownTools, upTo)
    if (steps.length) rows.push(<Steps key={`live-tools-${shownTools}`} steps={steps} />)
    shownTools = upTo
    rows.push(<Assistant key={m.id} session={session} streaming={running && i === pending.length - 1 && shownTools === tools.length} text={m.text} />)
  })
  const rest = stepsBetween(shownTools, tools.length)
  if (rest.length) rows.push(<Steps key={`live-tools-${shownTools}`} steps={rest} />)
  return (
    <>
      {rows}
      {running && (!pending.length || shownTools < tools.length) && (
        <Shimmer className="self-start text-sm">{live?.tools.some(t => t.id === "handoff" && t.state === "running") ? "starting a new thread…" : "working…"}</Shimmer>
      )}
    </>
  )
})

const PendingTail = memo(function PendingTail({
  session,
  pending,
  onRetry,
}: {
  session: string
  pending?: HistoryMessage[]
  onRetry?: (clientId: string) => void
}) {
  if (!pending?.length) return null
  return (
    <>
      {pending.map((m, i) => {
        if (m.role !== "user") return null
        const id = m.client_id ?? String(m.row_id ?? i)
        return (
          <User
            at={m.timestamp}
            delivery={m.delivery}
            images={m.images}
            key={`pending:${id}`}
            onRetry={m.delivery === "failed" && onRetry ? () => onRetry(id) : undefined}
            session={session}
            steered={m.steered}
            text={m.text}
          />
        )
      })}
    </>
  )
})

export const Transcript = memo(function Transcript({
  session,
  messages,
  pending,
  prs,
  live,
  running,
  notes,
  compact = false,
  onRetry,
}: {
  session: string
  messages: HistoryMessage[]
  pending?: HistoryMessage[]
  prs?: PullLink[]
  live: Live | null
  running: boolean
  notes?: Note[]
  compact?: boolean
  onRetry?: (clientId: string) => void
}) {
  // A message shown outside its chat (the gateway log) has no session to vote in.
  const votes = useChatVotes(session, !compact && session !== "")
  const sessionPrs = useMemo(() => {
    const known: PrRepos = new Map()
    for (const link of prs ?? []) {
      const pr = prOf(link.url)
      if (pr) rememberPr(known, pr.repo, pr.number)
    }
    for (const message of messages) if (message.role !== "tool") collectPrs(known, message.text)
    return known
  }, [messages, prs])
  return (
    <Compact.Provider value={compact}>
      <VotesContext.Provider value={votes}>
        <TooltipProvider delayDuration={300}>
          <StopScrollProvider>
            <SessionPrs.Provider value={sessionPrs}>
              <HistoryBlocks messages={messages} notes={notes} session={session} />
              <LiveTail live={live} messages={messages} running={running} session={session} />
            </SessionPrs.Provider>
            <PendingTail onRetry={onRetry} pending={pending} session={session} />
          </StopScrollProvider>
        </TooltipProvider>
      </VotesContext.Provider>
    </Compact.Provider>
  )
})
