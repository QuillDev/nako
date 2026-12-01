import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { SearchableDropdown } from "@/components/ui/searchable-dropdown"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { sourceName } from "@/lib/outside"
import { fullTime } from "@/lib/times"
import { useDrawer } from "./drawer"

type VoteRow = { platform: string; vote: number; voter: string; voter_name: string | null; at: number; session: string | null; row_id: number | null; title: string | null; portal: boolean; text: string }
type VotePage = { karma: number; votes: VoteRow[]; before: number | null }

const PLATFORMS = [{ value: "", label: "All platforms" }, { value: "portal", label: "Portal" }, { value: "slack", label: "Slack" }, { value: "discord", label: "Discord" }]
const KINDS = [{ value: "", label: "All votes" }, { value: "up", label: "Good" }, { value: "down", label: "Bad" }]

// The first line of a reply, without markdown marks, for a one-line row.
const firstLine = (text: string) => text.replace(/<signoff>[^<]*<\/signoff>/gi, "").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim()

export function VotesSettings() {
  const { go } = useDrawer()
  const [platform, setPlatform] = useState("")
  const [kind, setKind] = useState("")
  const [before, setBefore] = useState<number | null>(null)
  const [data, setData] = useState<VotePage | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams()
    if (platform) params.set("platform", platform)
    if (kind) params.set("vote", kind)
    if (before) params.set("before", String(before))
    const query = params.toString()
    api<VotePage>(query ? `/api/votes?${query}` : "/api/votes", { signal: controller.signal })
      .then(page => {
        setError("")
        return setData(old => (before && old ? { ...page, votes: [...old.votes, ...page.votes] } : page))
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [platform, kind, before])
  const filter = (set: (v: string) => void) => (value: string) => {
    setData(null)
    setBefore(null)
    set(value)
  }
  return (
    <section aria-label="Votes" className="flex flex-col gap-3 text-sm">
      <div className="flex items-baseline gap-2.5 pt-1 pb-3">
        <span className="font-semibold text-4xl tabular-nums tracking-tight">{data ? (data.karma > 0 ? `+${data.karma}` : data.karma) : "\u00a0"}</span>
        <span className="text-muted-foreground">karma</span>
      </div>
      <div className="flex gap-2">
        <SearchableDropdown label="Platform" value={platform} options={PLATFORMS} onPick={filter(setPlatform)} />
        <SearchableDropdown label="Votes" value={kind} options={KINDS} onPick={filter(setKind)} />
      </div>
      {error && <p role="alert">{error}</p>}
      {data && data.votes.length === 0 && <p className="px-2 py-1 text-muted-foreground">No votes yet.</p>}
      <ul className="divide-y">
        {data?.votes.map(row => {
          const open = row.portal && row.session ? () => go(`#/c/${row.session}`) : undefined
          const Icon = row.vote > 0 ? ThumbsUpIcon : ThumbsDownIcon
          const body = (
            <>
              <Icon aria-label={row.vote > 0 ? "Good" : "Bad"} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{firstLine(row.text) || "Reply not found"}</span>
                <span className="truncate text-muted-foreground text-xs">
                  {[row.voter_name || row.voter, sourceName(row.platform), row.title, fullTime(row.at)].filter(Boolean).join(" · ")}
                </span>
              </span>
            </>
          )
          const key = `${row.platform}:${row.session}:${row.row_id}:${row.voter}:${row.at}`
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
      {data?.before && <Button className="self-start" onClick={() => setBefore(data.before)} size="sm" variant="outline">Older votes</Button>}
    </section>
  )
}
