import { ArrowDownIcon, ArrowUpIcon, Trash2Icon } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { Button, ConfirmDialog, Input, MultiSelect, SearchableSelect } from "nakomponents"
import { navigate } from "@/hooks/use-portal"
import { api } from "@/lib/api"
import { d, type Infer } from "@/lib/decode"
import { formatDocTime } from "@/lib/docs"
import { chatTitleOf, useChatTitle } from "@/lib/session-refs"
import type { SessionRow } from "@/lib/types"
import { PageHeader } from "./header"

const Watched = d.object({
  id: d.string(),
  name: d.string(),
  url: d.string(),
  home: d.string(),
  added_at: d.number(),
  checked_at: d.number().nullable(),
  error: d.string().nullable(),
})
type Watched = Infer<typeof Watched>
const WatchedList = d.array(Watched)

type Column = "name" | "home" | "checked" | "error"
type Match = "contains" | "exact"
const COLUMNS: Array<{ key: Column; label: string }> = [
  { key: "name", label: "File" },
  { key: "home", label: "Home thread" },
  { key: "checked", label: "Last checked" },
  { key: "error", label: "Last error" },
]

const iso = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString())

function text(row: Watched, column: Column): string {
  if (column === "name") return row.name
  if (column === "home") return chatTitleOf(row.home) || row.home
  if (column === "checked") return formatDocTime(iso(row.checked_at))
  return row.error ?? ""
}

function HomeLink({ session }: { session: string }) {
  const title = useChatTitle(session)
  return <a className="hover:underline" href={`#/c/${session}`}>{title || session}</a>
}

function SortHeader({ column, label, sort, onSort }: { column: Column; label: string; sort: { column: Column; up: boolean }; onSort: (c: Column) => void }) {
  const Arrow = sort.up ? ArrowUpIcon : ArrowDownIcon
  return (
    <th aria-sort={sort.column === column ? (sort.up ? "ascending" : "descending") : "none"} className="whitespace-nowrap px-2 py-1.5 text-left font-medium">
      <button className="inline-flex items-center gap-1" onClick={() => onSort(column)} type="button">
        {label}
        {sort.column === column && <Arrow className="size-3" />}
      </button>
    </th>
  )
}

export function CommentWatch({ sessions }: { sessions: SessionRow[] }) {
  const [rows, setRows] = useState<Watched[] | null>(null)
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [match, setMatch] = useState<Match>("contains")
  const [filters, setFilters] = useState<Record<Column, string[]>>({ name: [], home: [], checked: [], error: [] })
  const [sort, setSort] = useState<{ column: Column; up: boolean }>({ column: "name", up: true })
  const [file, setFile] = useState("")
  const [home, setHome] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<unknown>("/api/comment-watch")
    .then(raw => { setRows(WatchedList.parse(raw)); return null })
    .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))), [])
  useEffect(() => { void load() }, [load])

  const add = async () => {
    if (!file.trim() || !home) return
    setBusy(true)
    setError("")
    try {
      await api("/api/comment-watch", { method: "POST", body: { file: file.trim(), home } })
      setFile("")
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string) => {
    try {
      await api(`/api/comment-watch/${encodeURIComponent(id)}`, { method: "DELETE" })
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const options = useMemo(() => Object.fromEntries(COLUMNS.map(({ key }) => [key,
    [...new Set((rows ?? []).map(r => text(r, key)))].toSorted().map(v => ({ value: v, label: v || "(none)" }))])) as Record<Column, Array<{ value: string; label: string }>>, [rows])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    const hit = (value: string) => (match === "exact" ? value.toLowerCase() === q : value.toLowerCase().includes(q))
    const kept = (rows ?? []).filter(r =>
      COLUMNS.every(({ key }) => filters[key].length === 0 || filters[key].includes(text(r, key)))
      && (!q || COLUMNS.some(({ key }) => hit(text(r, key)))))
    const value = (r: Watched) => (sort.column === "checked" ? r.checked_at ?? 0 : text(r, sort.column).toLowerCase())
    return kept.toSorted((a, b) => {
      const [x, y] = [value(a), value(b)]
      return (x < y ? -1 : x > y ? 1 : 0) * (sort.up ? 1 : -1)
    })
  }, [rows, query, match, filters, sort])

  const chats = useMemo(() => sessions.map(s => ({ value: s.id, label: s.title || s.id })), [sessions])
  const onSort = (column: Column) => setSort(s => ({ column, up: s.column === column ? !s.up : true }))

  return (
    <>
      <PageHeader back={() => navigate("#/docs")} title="Watched for comments" />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-6">
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label="Drive link" className="h-8 min-w-64 flex-1" onChange={e => setFile(e.target.value)} placeholder="Drive link" value={file} />
          <SearchableSelect className="h-8 w-64" label="Home thread" onValueChange={setHome} options={chats} placeholder="Home thread" value={home} />
          <Button disabled={busy || !file.trim() || !home} onClick={() => void add()} size="sm">Watch</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label="Search" className="h-8 min-w-48 flex-1" onChange={e => setQuery(e.target.value)} placeholder="Search" type="search" value={query} />
          {(["contains", "exact"] as const).map(m => (
            <Button key={m} onClick={() => setMatch(m)} size="sm" variant={match === m ? "secondary" : "ghost"}>{m}</Button>
          ))}
        </div>
        {error && <p className="text-destructive text-sm" role="alert">{error}</p>}
        <table className="w-full min-w-[640px] text-sm">
          <thead className="text-muted-foreground text-xs">
            <tr>
              {COLUMNS.map(c => <SortHeader column={c.key} key={c.key} label={c.label} onSort={onSort} sort={sort} />)}
              <th><span className="sr-only">Remove</span></th>
            </tr>
            <tr>
              {COLUMNS.map(c => (
                <th className="px-2 pb-1.5 font-normal" key={c.key}>
                  <MultiSelect className="h-7 w-full" clearable label={c.label} onValueChange={v => setFilters(f => ({ ...f, [c.key]: v }))} options={options[c.key]} placeholder="All" value={filters[c.key]} />
                </th>
              ))}
              <th><span className="sr-only">Remove</span></th>
            </tr>
          </thead>
          <tbody>
            {shown.map(r => (
              <tr className="border-t" key={r.id}>
                <td className="px-2 py-1.5"><a className="hover:underline" href={r.url} rel="noreferrer" target="_blank">{r.name}</a></td>
                <td className="px-2 py-1.5"><HomeLink session={r.home} /></td>
                <td className="px-2 py-1.5 tabular-nums">{formatDocTime(iso(r.checked_at))}</td>
                <td className="px-2 py-1.5 text-destructive">{r.error}</td>
                <td className="px-2 py-1.5 text-right">
                  <ConfirmDialog
                    confirmLabel="Remove"
                    onConfirm={() => remove(r.id)}
                    title={`Stop watching ${r.name}?`}
                    trigger={<Button aria-label={`Remove ${r.name}`} size="icon" variant="ghost"><Trash2Icon className="size-4" /></Button>}
                    variant="destructive"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
