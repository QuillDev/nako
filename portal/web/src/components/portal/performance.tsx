import { barX, defineChart, rect, stack } from "@tanstack/charts"
import { scaleBand } from "@tanstack/charts/scales/band"
import { scaleLinear } from "@tanstack/charts/scales/linear"
import { tooltip } from "@tanstack/charts/tooltip"
import { Chart } from "@tanstack/react-charts"
import { ChevronLeftIcon } from "lucide-react"
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"

type Phases = Record<string, number>
type Turn = { id: number; session: string; title: string | null; source: string; at: number; ms: number; model: string | null; rounds: number; outcome: string; phases: Phases }
type TurnPage = { turns: Turn[]; before: number | null }
type Step = { round: number; phase: string; start: number; ms: number; tool?: string; waitingOn?: string; failed?: boolean; error?: string }
type Timeline = { id: number; session: string; title: string | null; at: number; ms: number; model: string | null; rounds: number; outcome: string; error: string | null; steps: Step[] }

// What the agent records, folded into the few parts worth telling apart at a glance.
const PARTS = [
  { label: "Waiting for an earlier turn", color: "#b08968", phases: ["waiting behind an earlier turn"] },
  { label: "Nako overhead", color: "#475569", phases: ["nako setup", "other"] },
  { label: "Starting the model", color: "#64748b", phases: ["starting the model"] },
  { label: "Waiting for the model to answer", color: "#a78bfa", phases: ["waiting for the model to answer"] },
  // Turns timed before replies were split part by part only know this much.
  { label: "Before first token", color: "#8b5cf6", phases: ["model before its first token"] },
  { label: "Thinking", color: "#7c3aed", phases: ["model thinking"] },
  { label: "Writing a tool call", color: "#0ea5e9", phases: ["model writing a tool call"] },
  { label: "Writing", color: "#38bdf8", phases: ["model writing", "model writing text"] },
  { label: "Running tools", color: "#2dd4bf", phases: ["tools the model's own CLI ran", "tools nako ran"] },
  { label: "Sleeping or polling", color: "#f59e0b", phases: ["sleeping or polling"] },
]
const PART_OF = new Map(PARTS.flatMap(part => part.phases.map(phase => [phase, part.label] as const)))
const COLOR = { domain: PARTS.map(part => part.label), range: PARTS.map(part => part.color) }
const THEME = { foreground: "var(--foreground)", muted: "var(--muted-foreground)", grid: "var(--border)", background: "transparent" }
const ROW = 28
const NONE: Turn[] = []

function duration(ms: number) {
  if (ms >= 60_000) return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
}

function when(at: number) {
  return new Date(at * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

function Legend({ used }: { used: Set<string> }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-xs">
      {PARTS.filter(part => used.has(part.label)).map(part => (
        <li key={part.label} className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: part.color }} />{part.label}</li>
      ))}
    </ul>
  )
}

const NARROW = "(max-width: 640px)"
function watchNarrow(changed: () => void) {
  const query = matchMedia(NARROW)
  query.addEventListener("change", changed)
  return () => query.removeEventListener("change", changed)
}
function useNarrow() {
  return useSyncExternalStore(watchNarrow, () => matchMedia(NARROW).matches)
}

function useRead<T>(path: string | null) {
  const [state, setState] = useState<{ path: string | null; data?: T; error?: string }>({ path: null })
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    api<T>(path, { signal: controller.signal })
      .then(data => setState({ path, data }))
      .catch(e => { if (!controller.signal.aborted) setState({ path, error: e.message }) })
    return () => controller.abort()
  }, [path])
  return state.path === path ? state : { path }
}

function TurnList({ session, onOpen }: { session?: string; onOpen: (id: number) => void }) {
  const [pages, setPages] = useState<{ key: string; older: Turn[]; before: number | null | undefined }>({ key: "", older: [], before: undefined })
  const key = session ?? ""
  const first = useRead<TurnPage>(session ? `/api/timings?session=${encodeURIComponent(session)}` : "/api/timings")
  const older = pages.key === key ? pages.older : NONE
  const turns = useMemo(() => [...(first.data?.turns ?? []), ...older], [first.data, older])
  const before = pages.key === key && pages.before !== undefined ? pages.before : first.data?.before ?? null
  const [busy, setBusy] = useState(false)
  const narrow = useNarrow()

  const definition = useMemo(() => {
    const labels = new Map(turns.map(turn => {
      const title = session ? "" : turn.title?.slice(0, narrow ? 14 : 22)
      return [String(turn.id), [title, narrow && title ? "" : when(turn.at), duration(turn.ms)].filter(Boolean).join(" · ")]
    }))
    const sorted = turns.map(turn => turn.ms).toSorted((a, b) => a - b)
    const longest = sorted.at(-1) ?? 0
    // One very long turn must not flatten the rest: the axis ends a little past a typical long turn.
    const end = Math.min(longest, (sorted[Math.floor(sorted.length * 0.9)] ?? longest) * 1.5) || 1
    const rows = turns.flatMap(turn => PARTS.map(part => ({
      turn: String(turn.id), part: part.label, ms: part.phases.reduce((n, phase) => n + (turn.phases[phase] ?? 0), 0),
    })).filter(row => row.ms > 0))
    return defineChart({
      marks: [barX(rows, { x: "ms", y: "turn", color: "part", layout: stack({ order: COLOR.domain }), radius: { end: 3, stack: "outer" }, maxThickness: 12 })],
      scales: {
        x: { scale: scaleLinear().domain([0, end]), axis: { line: false, ticks: { count: 4, format: duration } }, grid: true },
        y: { scale: () => scaleBand<string>().padding(0.35), axis: { line: false, ticks: { line: false, format: (id: string) => labels.get(id) ?? "" } } },
      },
      color: COLOR,
      theme: THEME,
      clip: true,
      tooltip: { use: tooltip, format: point => `${point.datum.part}: ${duration(point.datum.ms)}` },
    })
  }, [turns, session, narrow])

  if (first.error) return <p role="alert">{first.error}</p>
  if (!first.data) return <output className="text-muted-foreground">Loading turns…</output>
  if (turns.length === 0) return <p className="text-muted-foreground">No turns timed yet.</p>
  const used = new Set(turns.flatMap(turn => Object.entries(turn.phases).filter(([, ms]) => ms > 0).map(([phase]) => PART_OF.get(phase) ?? "")))
  return (
    <>
      <Legend used={used} />
      <Chart ariaLabel="Where each turn's time went" definition={definition} height={turns.length * ROW + 36}
        onSelect={point => { if (point) onOpen(Number(point.datum.turn)) }} />
      {before && <Button className="self-start" disabled={busy} size="sm" variant="outline" onClick={() => {
        setBusy(true)
        const query = new URLSearchParams({ before: String(before), ...(session ? { session } : {}) })
        void api<TurnPage>(`/api/timings?${query}`).then(page => setPages({ key, older: [...older, ...page.turns], before: page.before })).finally(() => setBusy(false))
      }}>Load older turns</Button>}
    </>
  )
}

function TurnTimeline({ id, onBack }: { id: number; onBack: () => void }) {
  const read = useRead<Timeline>(`/api/timings/${id}`)
  const turn = read.data
  const definition = useMemo(() => {
    const rows = (turn?.steps ?? []).map((step, index) => ({
      key: index, row: step.round ? String(step.round) : "Queued", part: PART_OF.get(step.phase) ?? step.phase,
      start: step.start, end: step.start + step.ms, ms: step.ms, tool: step.tool, waitingOn: step.waitingOn, failed: Boolean(step.failed), error: step.error,
    }))
    const base = { x1: "start", x2: "end", y: "row", color: "part" } as const
    return defineChart({
      marks: [
        rect(rows.filter(row => !row.failed), base),
        rect(rows.filter(row => row.failed), { ...base, stroke: "var(--destructive)", strokeWidth: 2 }),
      ],
      scales: {
        x: { scale: scaleLinear, axis: { line: false, ticks: { count: 5, format: duration } }, grid: true },
        y: { scale: () => scaleBand<string>().padding(0.4), axis: { line: false, ticks: { line: false } } },
      },
      color: COLOR,
      theme: THEME,
      tooltip: {
        use: tooltip,
        format: point => [point.datum.tool ?? point.datum.part, point.datum.waitingOn ? `waiting on ${point.datum.waitingOn}` : "", duration(point.datum.ms), point.datum.failed ? `failed${point.datum.error ? `: ${point.datum.error}` : ""}` : ""].filter(Boolean).join(" · "),
      },
    })
  }, [turn])

  const back = <Button className="self-start" onClick={onBack} size="sm" variant="ghost"><ChevronLeftIcon />Turns</Button>
  if (read.error) return <>{back}<p role="alert">{read.error}</p></>
  if (!turn) return <>{back}<output className="text-muted-foreground">Loading turn…</output></>
  const rounds = new Set(turn.steps.map(step => step.round)).size
  return (
    <>
      {back}
      <div>
        <h3 className="font-medium">{when(turn.at)}</h3>
        <p className="text-muted-foreground">{[turn.title, duration(turn.ms), turn.model].filter(Boolean).join(" · ")}</p>
        {turn.error && <p className="text-destructive">{turn.error}</p>}
      </div>
      <Legend used={new Set(turn.steps.map(step => PART_OF.get(step.phase) ?? ""))} />
      <Chart ariaLabel="This turn step by step" definition={definition} height={rounds * ROW + 36} />
    </>
  )
}

/** Where turn time goes: a chat's turns as bars, and one turn as a timeline. */
export function PerformanceSettings({ session }: { session?: string }) {
  const [scope, setScope] = useState<"chat" | "all">(session ? "chat" : "all")
  const [turn, setTurn] = useState<number | null>(null)
  const shown = scope === "chat" ? session : undefined
  return (
    <section aria-label="Performance" className="flex flex-col gap-4 text-sm">
      {turn !== null ? <TurnTimeline id={turn} onBack={() => setTurn(null)} /> : (
        <>
          <div className="flex min-h-8 items-center justify-between gap-2">
            <span className="text-muted-foreground">Where each turn's time went</span>
            {session && <Button size="sm" variant="outline" onClick={() => setScope(scope === "chat" ? "all" : "chat")}>{scope === "chat" ? "Show all chats" : "Show this chat"}</Button>}
          </div>
          <TurnList key={shown ?? ""} session={shown} onOpen={setTurn} />
        </>
      )}
    </section>
  )
}
