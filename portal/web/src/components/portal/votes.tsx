import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { SearchableDropdown } from "@/components/ui/searchable-dropdown"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { useEmojiNames } from "@/lib/emoji-names"
import { fullTime } from "@/lib/times"
import { useDrawer } from "./drawer"
import { SourceMark } from "./source-mark"

type ReactionRow = {
  emoji: string; platform: string; channel: string; message_id: string; user: string | null; user_name: string | null
  at: number; text: string; session: string | null; title: string | null; portal: boolean
}
type ReactionPage = { rows: ReactionRow[]; before: number | null }
type VotePage = { karma: number }

const PLATFORMS = [{ value: "", label: "All platforms" }, { value: "portal", label: "Portal" }, { value: "slack", label: "Slack" }, { value: "discord", label: "Discord" }]
const UP = new Set(["+1", "thumbsup", "👍"])
const DOWN = new Set(["-1", "thumbsdown", "👎"])

// The first line of a reply, without markdown marks, for a one-line row.
const firstLine = (text: string) => text.replace(/<signoff>[^<]*<\/signoff>/gi, "").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim()
const bare = (name: string) => name.replace(/::skin-tone-\d$/, "").replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")

/** Thumbs as the outline icons the app already uses; anything else as the emoji, or a custom one by name. */
function Reaction({ name, glyph }: { name: string; glyph: string | null }) {
  const plain = bare(name)
  if (UP.has(plain)) return <ThumbsUpIcon aria-label="+1" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
  if (DOWN.has(plain)) return <ThumbsDownIcon aria-label="-1" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
  return glyph
    ? <span aria-label={plain} className="grid size-4 shrink-0 place-items-center pt-0.5 text-[15px] leading-none">{glyph}</span>
    : <span className="mt-0.5 max-w-16 shrink-0 truncate text-muted-foreground text-xs">:{plain}:</span>
}

export function VotesSettings() {
  const { go } = useDrawer()
  const emojiOf = useEmojiNames()
  const [platform, setPlatform] = useState("")
  const [emoji, setEmoji] = useState("")
  const [before, setBefore] = useState<number | null>(null)
  const [karma, setKarma] = useState<number | null>(null)
  const [used, setUsed] = useState<string[]>([])
  const [data, setData] = useState<ReactionPage | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    api<VotePage>("/api/votes", { signal: controller.signal }).then(page => setKarma(page.karma)).catch(() => {})
    api<string[]>("/api/reactions/emojis", { signal: controller.signal }).then(setUsed).catch(() => {})
    return () => controller.abort()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams()
    if (platform) params.set("platform", platform)
    if (emoji) params.set("emoji", emoji)
    if (before) params.set("before", String(before))
    const query = params.toString()
    api<ReactionPage>(query ? `/api/reactions?${query}` : "/api/reactions", { signal: controller.signal })
      .then(page => {
        setError("")
        return setData(old => (before && old ? { ...page, rows: [...old.rows, ...page.rows] } : page))
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [platform, emoji, before])
  const filter = (set: (v: string) => void) => (value: string) => {
    setData(null)
    setBefore(null)
    set(value)
  }
  const emojiOptions = [
    { value: "", label: "All reactions" },
    ...used.map(name => {
      const plain = bare(name)
      const shown = UP.has(plain) ? "👍" : DOWN.has(plain) ? "👎" : emojiOf(name).glyph
      return { value: name, label: shown ? `${shown} ${plain}` : `:${plain}:` }
    }),
  ]
  return (
    <section aria-label="Votes" className="flex flex-col gap-3 text-sm">
      <div className="flex items-baseline gap-2.5 pt-1 pb-3">
        <span className="font-semibold text-4xl tabular-nums tracking-tight">{karma !== null ? (karma > 0 ? `+${karma}` : karma) : "\u00a0"}</span>
        <span className="text-muted-foreground">karma</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <SearchableDropdown label="Platform" value={platform} options={PLATFORMS} onPick={filter(setPlatform)} />
        <SearchableDropdown label="Reaction" value={emoji} options={emojiOptions} onPick={filter(setEmoji)} />
      </div>
      {error && <p role="alert">{error}</p>}
      {data && data.rows.length === 0 && <p className="px-2 py-1 text-muted-foreground">No reactions yet.</p>}
      <ul className="divide-y">
        {data?.rows.map(row => {
          const open = row.portal && row.session ? () => go(`#/c/${row.session}`) : undefined
          const body = (
            <>
              <Reaction name={row.emoji} glyph={emojiOf(row.emoji).glyph} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{firstLine(row.text) || "Reply not found"}</span>
                <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                  <SourceMark platform={row.platform} />
                  <span className="truncate">{[row.user_name || row.user, row.title, fullTime(row.at)].filter(Boolean).join(" · ")}</span>
                </span>
              </span>
            </>
          )
          const key = `${row.platform}:${row.channel}:${row.message_id}:${row.user}:${row.emoji}`
          return (
            <li key={key}>
              {open ? (
                <button className="flex w-full gap-3 rounded-md px-2 py-2.5 text-left hover:bg-accent" onClick={open} type="button">{body}</button>
              ) : (
                <div className="flex gap-3 px-2 py-2.5">{body}</div>
              )}
            </li>
          )
        })}
      </ul>
      {data?.before && <Button className="self-start" onClick={() => setBefore(data.before)} size="sm" variant="outline">Older reactions</Button>}
    </section>
  )
}
