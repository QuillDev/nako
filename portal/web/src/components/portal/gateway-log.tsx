import { SearchIcon, XIcon } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Conversation, ConversationContent } from "@/components/ai-elements/conversation"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { MultiSelect } from "@/components/ui/multi-select"
import { SearchableDropdown } from "@/components/ui/searchable-dropdown"
import { Skeleton } from "@/components/ui/skeleton"
import { api } from "@/lib/api"
import { useEmojiNames } from "@/lib/emoji-names"
import { fullTime } from "@/lib/times"
import type { HistoryMessage } from "@/lib/types"
import { useDrawer } from "./drawer"
import { GatewayContext } from "./gateway-context"
import { GatewayRowSkeletons } from "./gateway-log-loading"
import { PANEL, SHEET } from "./panel"
import { SourceMark } from "./source-mark"
import { Transcript } from "./transcript"

type Row = {
  key: string; platform: string; channel: string; channel_name: string | null; message_id: string; user_id: string | null
  user_name: string | null; nako: boolean; text: string; at: number; outcome: string | null; reactions: string[]
  edited: boolean; deleted: boolean; session: string | null; backfilled: boolean
}
type Page = { rows: Row[]; before: number | null }
type Filters = {
  channels: Array<{ platform: string; channel: string; name: string | null }>; people: Array<{ platform: string; user: string; name: string | null }>
  bots: Array<{ platform: string; user: string }>
}
type Event = { kind: string; at: number; detail?: string | null; reason?: string | null; text?: string | null }
type Detail = {
  platform: string; channel: string; channel_name: string | null; message_id: string; user_name: string | null; nako: boolean; text: string
  at: number; backfilled: boolean; session: string | null; in_reply_to: { user_name: string | null; text: string | null } | null
  events: Event[]; reactions: Array<{ emoji: string; user: string | null; removed: boolean }>
}

const PLATFORMS = [{ value: "slack", label: "Slack" }, { value: "discord", label: "Discord" }, { value: "portal", label: "Portal" }]
const KINDS = [
  { value: "", label: "Everything" }, { value: "people", label: "People's messages" }, { value: "nako", label: "Nako's posts" },
  { value: "replied", label: "Replied to" }, { value: "ignored", label: "Ignored" },
]
/** The shared multiselect drawn as one row of pills, the height of the dropdowns beside it. */
const PILL = "[&_[data-slot=multi-select-trigger]]:min-h-8 [&_[data-slot=multi-select-trigger]]:flex-nowrap [&_[data-slot=multi-select-trigger]]:rounded-full [&_[data-slot=multi-select-trigger]]:py-0.5 [&_[data-slot=multi-select-trigger]>div]:flex-nowrap"
const DECISIONS: Record<string, string> = {
  ignored: "Ignored", "judge respond": "Judge: respond", "judge skip": "Judge: skip", "judge undecided": "Judge: undecided",
  "judge failed": "Judge failed", turn: "Started a turn", "joined turn": "Joined a running turn", "stopped turn": "Stopped",
  "no reply": "Chose not to reply", "turn failed": "Turn failed",
}

/** Slack and Discord write links, people and channels as <...> tokens. */
const TOKEN = /<(https?:\/\/[^|>\s]+|mailto:[^|>\s]+)(?:\|([^>]*))?>|<@[!&]?(\w+)(?:\|([^>]*))?>|<#(\w+)(?:\|([^>]*))?>|<!(here|channel|everyone)(?:\|[^>]*)?>|<a?(:\w+:)\d+>/g
/** Slack bolds with one star, where Markdown takes two; any other star there is just a star. */
const SLACK_STARS = new RegExp(`${TOKEN.source}|(?<![\\w*])\\*(?=\\S)([^*\\n]+)(?<=\\S)\\*(?![\\w*])|\\*`, "g")
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/
type Names = (kind: "user" | "channel", id: string) => string | null

/** A Slack or Discord message in the form a chat draws: Markdown for Nako's words, text for a person's, `words` for a one-line preview. Portal chats are in that form already. */
function readable(text: string, platform: string, names: Names, form: "markdown" | "text" | "words") {
  if (platform === "portal") return text
  const slack = platform === "slack"
  const decode = (s: string) => slack ? s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : s
  const token = (as: typeof form) => (all: string, url?: string, label?: string, user?: string, userName?: string, channel?: string, channelName?: string, everyone?: string, emoji?: string, bold?: string): string => {
    if (user) return `@${userName || names("user", user) || "someone"}`
    if (channel) return `#${(channelName || names("channel", channel) || "channel").replace(/^#/, "")}`
    if (everyone) return `@${everyone}`
    if (emoji) return emoji
    if (url) {
      const href = slack ? url.replace(/&amp;/g, "&") : url
      const shown = label || href.replace(/^mailto:/, "")
      if (as === "markdown") return `[${shown.replace(/[\\[\]*_`~]/g, "\\$&")}](<${href}>)`
      return as === "words" || !label || label === href ? shown : `${shown} (${href})`
    }
    // Only the Slack pattern reaches here: a bolded run, or a lone star.
    if (as !== "markdown") return bold ? bold.replace(TOKEN, token(as)) : all
    return bold ? `**${bold.replace(TOKEN, token(as))}**` : `\\${all}`
  }
  const tokens = slack ? SLACK_STARS : TOKEN
  if (form !== "markdown") return decode(text.replace(tokens, token(form)))
  // Code keeps its characters as written; Markdown reads the rest.
  return text.split(CODE).map((part, i) => i % 2 ? decode(part.replace(TOKEN, token("text"))) : part.replace(tokens, token("markdown"))).join("")
}

/** A quiet line in a transcript: what happened to a message, not something anyone said. */
const line = (text: string, at?: number): HistoryMessage => ({ role: "user", text, timestamp: at, origin: { type: "agent", id: null } })

/** A logged message and what came of it, as the rows a chat's transcript draws: people as the one writing, Nako as herself, the rest as quiet lines. */
function asTranscript(detail: Detail, names: Names): HistoryMessage[] {
  const said = (text: string | null | undefined, nako: boolean) => readable(text ?? "", detail.platform, names, nako ? "markdown" : "text")
  const row = detail.platform === "portal" ? Number(detail.message_id) : undefined
  const out: HistoryMessage[] = []
  if (detail.in_reply_to) out.push(line(`In reply to ${detail.in_reply_to.user_name ?? "someone"}`), { role: "user", text: said(detail.in_reply_to.text, false) })
  out.push({ role: detail.nako ? "assistant" : "user", text: said(detail.text, detail.nako), timestamp: detail.at, row_id: row })
  for (const e of detail.events) {
    if (e.kind === "replied") out.push({ role: "assistant", text: said(e.text, true), timestamp: e.at })
    else if (e.kind === "edited") out.push(line(`Edited\n${said(e.text, false)}`, e.at))
    else if (e.kind === "deleted") out.push(line("Deleted", e.at))
    else out.push(line([DECISIONS[e.detail ?? ""] ?? e.detail, e.reason].filter(Boolean).join(" · "), e.at))
  }
  return out
}

const oneLine = (text: string) => text.replace(/<signoff>[^<]*<\/signoff>/gi, "").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim()
const where = (row: { platform: string; channel: string; channel_name: string | null }) =>
  row.channel_name ?? (row.platform === "portal" ? "Portal chat" : row.channel)

/** Whether a platform is among the picked ones; none picked means all. */
const onPicked = (platforms: string[], platform: string) => platforms.length === 0 || platforms.includes(platform)

/** The channel picker's choices: every channel the log has seen, on the picked platforms. */
function channelChoices(filters: Filters | null, platforms: string[]) {
  return [
    { value: "", label: "All channels" },
    ...(filters?.channels ?? []).filter(c => onPicked(platforms, c.platform))
      .map(c => ({ value: `${c.platform}\u0000${c.channel}`, label: c.name ?? c.channel }))
      .toSorted((a, b) => a.label.localeCompare(b.label)),
  ]
}

/** The person picker's choices: Nako, you in portal chats, and everyone the log has seen on the picked platforms. */
function peopleChoices(filters: Filters | null, platforms: string[]) {
  const many = platforms.length !== 1
  return [
    { value: "nako", label: "Nako" },
    ...(onPicked(platforms, "portal") ? [{ value: "you", label: "You (portal)" }] : []),
    ...(filters?.people ?? []).filter(p => onPicked(platforms, p.platform))
      .map(p => ({ value: `${p.platform}:${p.user}`, label: p.name ?? p.user, description: many ? PLATFORMS.find(x => x.value === p.platform)?.label : undefined }))
      .toSorted((a, b) => a.label.localeCompare(b.label)),
  ]
}

export function GatewayLog() {
  const { go, phone } = useDrawer()
  const emojiOf = useEmojiNames()
  const [text, setText] = useState("")
  const [search, setSearch] = useState("")
  const [platforms, setPlatforms] = useState<string[]>([])
  const [channel, setChannel] = useState("")
  const [users, setUsers] = useState<string[]>([])
  const [kind, setKind] = useState("")
  const [toNako, setToNako] = useState(false)
  const [pageRequest, setPageRequest] = useState<{ before: number } | null>(null)
  const before = pageRequest?.before ?? null
  const [data, setData] = useState<(Page & { cursor: number | null }) | null>(null)
  const [filters, setFilters] = useState<Filters | null>(null)
  const [error, setError] = useState("")
  const loading = !error && (!data || before !== data.cursor)
  const [detailError, setDetailError] = useState("")
  const [open, setOpen] = useState<Row | null>(null)
  const [loaded, setLoaded] = useState<{ key: string; detail: Detail } | null>(null)
  const detail = open && loaded?.key === open.key ? loaded.detail : null

  // Search once typing pauses, not on every key.
  useEffect(() => {
    const next = text.trim()
    if (next === search) return
    const timer = setTimeout(() => { setError(""); setData(null); setPageRequest(null); setSearch(next) }, 300)
    return () => clearTimeout(timer)
  }, [text, search])
  useEffect(() => {
    const controller = new AbortController()
    api<Filters>("/api/gateway/filters", { signal: controller.signal }).then(setFilters).catch(() => {})
    return () => controller.abort()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const cursor = pageRequest?.before
    const params = new URLSearchParams()
    for (const p of platforms) params.append("platform", p)
    if (channel) params.set("channel", channel.split("\u0000")[1]!)
    for (const u of users) params.append("user", u)
    if (kind) params.set("kind", kind)
    if (toNako) params.set("to", "nako")
    if (search) params.set("text", search)
    if (cursor) params.set("before", String(cursor))
    api<Page>(`/api/gateway/log?${params}`, { signal: controller.signal })
      .then(page => {
        setError("")
        return setData(old => ({ ...page, cursor: cursor ?? null, rows: cursor && old ? [...old.rows, ...page.rows] : page.rows }))
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [platforms, channel, users, kind, toNako, search, pageRequest])
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const params = new URLSearchParams({ platform: open.platform, channel: open.channel, message: open.message_id })
    api<Detail>(`/api/gateway/message?${params}`, { signal: controller.signal })
      .then(found => setLoaded({ key: open.key, detail: found }))
      .catch(e => { if (!controller.signal.aborted) setDetailError(e.message) })
    return () => controller.abort()
  }, [open])

  const restart = () => { setError(""); setData(null); setPageRequest(null) }
  const pick = (current: string, set: (v: string) => void) => (value: string) => { if (value === current) return; restart(); set(value) }
  // Narrowing the platforms drops the channel and people no longer on them.
  const onPlatforms = (next: string[]) => {
    restart()
    setPlatforms(next)
    if (channel && !onPicked(next, channel.split("\u0000")[0]!)) setChannel("")
    setUsers(old => old.filter(u => peopleChoices(filters, next).some(o => o.value === u)))
  }
  const onUsers = (next: string[]) => { restart(); setUsers(next) }
  const channelOptions = channelChoices(filters, platforms)
  const peopleOptions = peopleChoices(filters, platforms)
  const names: Names = (what, id) => what === "channel" ? filters?.channels.find(c => c.channel === id)?.name ?? null
    : filters?.bots.some(b => b.user === id) ? "Nako" : filters?.people.find(p => p.user === id)?.name ?? null
  const glyph = (name: string) => emojiOf(name).glyph ?? `:${name.replace(/::skin-tone-\d$/, "")}:`

  return (
    <section aria-label="Logs" className="flex flex-col gap-3 text-sm">
      <label className="flex h-9 items-center gap-2 rounded-[10px] border border-input px-3 text-muted-foreground">
        <SearchIcon className="size-4 shrink-0" />
        <input aria-label="Search messages" className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
          onChange={e => setText(e.target.value)} placeholder="Search messages" value={text} />
        {text && <button aria-label="Clear search" className="rounded-full p-0.5 hover:text-foreground" onClick={() => setText("")} type="button"><XIcon className="size-3.5" /></button>}
      </label>
      <div className="flex flex-wrap gap-2">
        <MultiSelect className={`w-56 ${PILL}`} label="Platforms" placeholder="All platforms" value={platforms} options={PLATFORMS} onValueChange={onPlatforms} maxVisibleTags={2} />
        <SearchableDropdown label="Channel" value={channel} options={channelOptions} onPick={pick(channel, setChannel)} />
        <MultiSelect className={`w-52 ${PILL}`} label="People" placeholder="Anyone" value={users} options={peopleOptions} onValueChange={onUsers} maxVisibleTags={1} showSelectAll />
        <SearchableDropdown label="Kind" value={kind} options={KINDS} onPick={pick(kind, setKind)} />
        <Button aria-pressed={toNako} className="font-normal aria-pressed:bg-accent" onClick={() => { restart(); setToNako(on => !on) }} size="sm" variant="outline">To Nako</Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && data.rows.length === 0 && <p className="px-2 py-1 text-muted-foreground">Nothing matches.</p>}
      <ul aria-busy={loading} aria-label="Messages" className="divide-y">
        {data?.rows.map(row => (
          <li key={row.key}>
            <button className="flex w-full gap-3 rounded-md px-2 py-2.5 text-left hover:bg-accent" onClick={() => { setDetailError(""); setOpen(row) }} type="button">
              <SourceMark className="mt-[3px]" platform={row.platform} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={row.deleted ? "truncate text-muted-foreground line-through" : "truncate"}>{oneLine(readable(row.text, row.platform, names, "words")) || "(no text)"}</span>
                <span className="truncate text-muted-foreground text-xs">
                  {[row.user_name ?? row.user_id, where(row) === row.user_name ? null : where(row), row.outcome, row.edited ? "Edited" : null, fullTime(row.at)].filter(Boolean).join(" · ")}
                  {row.reactions.length > 0 && <> · {row.reactions.map(glyph).join(" ")}</>}
                </span>
              </span>
            </button>
          </li>
        ))}
        {loading && <GatewayRowSkeletons count={data ? 2 : 6} />}
      </ul>
      {data?.before && <Button className="self-start" disabled={loading} onClick={() => { setError(""); setPageRequest({ before: data.before! }) }} size="sm" variant="outline">Older</Button>}

      <MessageDialog detail={detail} error={detailError} glyph={glyph} names={names} onClose={() => setOpen(null)} onOpenChat={session => { setOpen(null); go(`#/c/${session}`) }} phone={phone} row={open} />
    </section>
  )
}

function MessageDialog({ row, detail, error, phone, glyph, names, onClose, onOpenChat }: {
  row: Row | null; detail: Detail | null; error: string; phone: boolean; glyph: (name: string) => string; names: Names; onClose: () => void; onOpenChat: (session: string) => void
}) {
  // Context stays on for the message it was turned on for; opening another starts on that message alone.
  const [contextFor, setContextFor] = useState<string | null>(null)
  const context = row !== null && contextFor === row.key
  return (
    <Dialog open={row !== null} onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent className={`${phone ? SHEET : PANEL} max-h-[85vh] overflow-y-auto sm:max-w-3xl`} showCloseButton={false}>
        {row && (
          <>
            <div className="flex items-start gap-2.5">
              <SourceMark className="mt-1" platform={row.platform} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <DialogTitle className="font-semibold text-sm">{row.user_name ?? row.user_id ?? "Unknown"}</DialogTitle>
                <DialogDescription className="truncate text-muted-foreground text-xs">{[where(row), fullTime(row.at)].join(" · ")}</DialogDescription>
              </div>
              <Button aria-label="Close" onClick={onClose} size="icon" variant="ghost"><XIcon /></Button>
            </div>
            {error ? <p role="alert">{error}</p>
              : context ? <GatewayContext key={row.key} channel={row.channel} message={row.message_id} platform={row.platform} render={(text, nako) => readable(text, row.platform, names, nako ? "markdown" : "text")} />
              : <MessageBody detail={detail} glyph={glyph} names={names} />}
            <div className="flex flex-wrap gap-2">
              <Button aria-pressed={context} className="aria-pressed:bg-accent" onClick={() => setContextFor(context ? null : row.key)} size="sm" variant="outline">{context ? "Just this message" : "Show in context"}</Button>
              {detail?.session && <Button onClick={() => onOpenChat(detail.session!)} size="sm" variant="outline">Open chat</Button>}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function MessageBody({ detail, glyph, names }: { detail: Detail | null; glyph: (name: string) => string; names: Names }) {
  const messages = useMemo(() => (detail ? asTranscript(detail, names) : []), [detail, names])
  if (!detail) return <div className="flex flex-col gap-2"><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-2/5" /></div>
  return (
    <>
      {/* The popup scrolls, not the chat inside it, and it opens at the message, not its end. */}
      <Conversation className="flex-none overflow-visible" initial={false} resize="instant">
        {/* Slack and Discord break lines where they're written; Markdown would join them. */}
        <ConversationContent className={detail.platform === "portal" ? "wrap-anywhere gap-6 p-0" : "wrap-anywhere gap-6 p-0 [&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap"}>
          <Transcript live={null} messages={messages} running={false} session={detail.platform === "portal" ? detail.channel : ""} />
        </ConversationContent>
      </Conversation>
      {detail.reactions.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-muted-foreground text-xs">Reactions</span>
          <div className="flex flex-wrap gap-1.5">
            {detail.reactions.map(r => (
              <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-input px-2.5 text-xs" key={`${r.emoji}:${r.user}`}>
                <span className="text-sm leading-none">{glyph(r.emoji)}</span>
                <span className={r.removed ? "text-muted-foreground line-through" : ""}>{r.user ?? "Someone"}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {detail.backfilled && <p className="text-muted-foreground text-xs">From Slack history. Reactions are as they stood then.</p>}
    </>
  )
}
