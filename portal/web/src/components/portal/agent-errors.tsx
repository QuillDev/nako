import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"

type AgentError = { id: number; session: string; title: string | null; source: string; at: number; tool: string | null; kind: string; detail: string }
type ErrorPage = { errors: AgentError[]; before: number | null }

export function AgentErrors() {
  const [data, setData] = useState<ErrorPage | null>(null)
  const [request, setRequest] = useState<{ before: number | null }>({ before: null })
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    const cursor = request.before
    let timer: ReturnType<typeof setTimeout>
    function read() {
      return api<ErrorPage>(cursor ? `/api/errors?before=${cursor}` : "/api/errors", { signal: controller.signal })
        .then(page => {
          if (controller.signal.aborted) return
          setError("")
          return setData(old => cursor && old ? { ...page, errors: [...old.errors, ...page.errors] } : page)
        })
        .catch(e => { if (!controller.signal.aborted) setError(e.message) })
        .finally(() => {
          if (controller.signal.aborted) return
          setBusy(false)
          // Preserve the reader's place once they have opened older pages.
          if (!cursor) timer = setTimeout(read, 30_000)
        })
    }
    void read()
    return () => { clearTimeout(timer); controller.abort() }
  }, [request])
  function load(before: number | null) {
    setBusy(true)
    setError("")
    setRequest({ before })
  }
  return (
    <section aria-label="Agent errors" className="space-y-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">Tool failures, provider retries and failed turns for this profile</span>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => load(null)}>Refresh</Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {busy && <output>Loading errors…</output>}
      {!busy && !error && data?.errors.length === 0 && <p>No agent errors recorded.</p>}
      <ul className="divide-y">
        {data?.errors.map(row => <li key={row.id} className="space-y-1 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <strong>{row.tool ?? row.kind}</strong>
            <time dateTime={new Date(row.at * 1000).toISOString()} className="text-xs text-muted-foreground">{new Date(row.at * 1000).toLocaleString()}</time>
          </div>
          <p className="whitespace-pre-wrap break-words">{row.detail}</p>
          <a className="break-all text-muted-foreground underline" href={`#/c/${encodeURIComponent(row.session)}`}>{row.source} · {row.title || row.session}</a>
        </li>)}
      </ul>
      {data?.before && <Button variant="outline" disabled={busy} onClick={() => load(data.before)}>Load older errors</Button>}
    </section>
  )
}
