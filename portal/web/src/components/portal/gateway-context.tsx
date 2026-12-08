// A logged message in its conversation: the messages around it, loading older ones as you scroll up and newer ones as you scroll down.
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { MessageResponse } from "@/components/ai-elements/message"
import { Skeleton } from "@/components/ui/skeleton"
import { api } from "@/lib/api"
import { fullTime } from "@/lib/times"

type ContextRow = { message_id: string; user_name: string | null; nako: boolean; text: string; at: number; edited: boolean; deleted: boolean }
type ContextPage = { rows: ContextRow[]; older: boolean; newer: boolean; thread: boolean }

export function GatewayContext({ platform, channel, message, render }: {
  platform: string; channel: string; message: string; render: (text: string, nako: boolean) => string
}) {
  const [page, setPage] = useState<ContextPage | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<"older" | "newer" | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const top = useRef<HTMLDivElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  // Height under the top edge before older rows go in, so the view stays on the same messages.
  const keep = useRef<number | null>(null)
  const centered = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ platform, channel, message })
    api<ContextPage>(`/api/gateway/context?${params}`, { signal: controller.signal })
      .then(setPage).catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [platform, channel, message])

  useLayoutEffect(() => {
    const el = box.current
    if (!el || !page) return
    if (!centered.current) {
      centered.current = true
      const mark = el.querySelector<HTMLElement>("[data-anchor]")
      if (mark) el.scrollTop = mark.offsetTop - el.clientHeight / 2 + mark.clientHeight / 2
    } else if (keep.current !== null) {
      el.scrollTop = el.scrollHeight - keep.current
      keep.current = null
    }
  }, [page])

  useEffect(() => {
    const el = box.current
    if (!el || !page) return
    const more = (dir: "older" | "newer") => {
      const edge = dir === "older" ? page.rows[0] : page.rows.at(-1)
      if (!edge || busy) return
      setBusy(dir)
      const params = new URLSearchParams({ platform, channel, message: edge.message_id, dir })
      api<ContextPage>(`/api/gateway/context?${params}`).then(next => {
        if (dir === "older") keep.current = el.scrollHeight - el.scrollTop
        return setPage(old => old && (dir === "older"
          ? { ...old, older: next.older, rows: [...next.rows, ...old.rows] }
          : { ...old, newer: next.newer, rows: [...old.rows, ...next.rows] }))
      }).catch(e => setError(e.message)).finally(() => setBusy(null))
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || !centered.current) continue
        if (entry.target === top.current && page.older) more("older")
        if (entry.target === bottom.current && page.newer) more("newer")
      }
    }, { root: el, rootMargin: "200px 0px" })
    if (top.current) observer.observe(top.current)
    if (bottom.current) observer.observe(bottom.current)
    return () => observer.disconnect()
  }, [page, busy, platform, channel])

  if (error) return <p role="alert">{error}</p>
  if (!page) return <div className="flex flex-col gap-3">{[0, 1, 2, 3].map(i => <Skeleton className="h-10 w-full" key={i} />)}</div>
  return (
    <div className="relative max-h-[60vh] overflow-y-auto pr-1" ref={box}>
      <div ref={top} />
      {page.older ? <Skeleton className="mb-3 h-10 w-full" /> : <p className="pb-3 text-muted-foreground text-xs">{page.thread ? "Start of thread" : "Start of conversation"}</p>}
      <ol className="flex flex-col gap-1">
        {page.rows.map(row => {
          const anchor = row.message_id === message
          return (
            <li className={anchor ? "rounded-md bg-accent px-2 py-2" : "rounded-md px-2 py-2"} data-anchor={anchor || undefined} key={row.message_id}>
              <div className="flex items-baseline gap-2 text-xs">
                <span className="font-medium text-foreground">{row.user_name ?? "Unknown"}</span>
                <span className="text-muted-foreground">{[fullTime(row.at), row.edited ? "Edited" : null, row.deleted ? "Deleted" : null].filter(Boolean).join(" · ")}</span>
              </div>
              <div className={`wrap-anywhere text-sm ${platform === "portal" ? "" : "[&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap"} ${row.deleted ? "text-muted-foreground line-through" : ""}`}>
                <MessageResponse>{render(row.text, row.nako) || "(no text)"}</MessageResponse>
              </div>
            </li>
          )
        })}
      </ol>
      {page.newer && <Skeleton className="mt-3 h-10 w-full" />}
      <div ref={bottom} />
    </div>
  )
}
