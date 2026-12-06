import { ExternalLinkIcon, LoaderCircleIcon, MessageSquareIcon, SquareIcon, Trash2Icon, XIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { api, ApiError } from "@/lib/api"
import { d, type Infer } from "@/lib/decode"
import { useChatTitle } from "@/lib/session-refs"
import { cn } from "@/lib/utils"
import { useDrawer } from "./drawer"
import { PANEL, SHEET, SlideToConfirm } from "./panel"

const Desktop = d.object({
  name: d.string(),
  state: d.enum(["running", "starting", "stopped"]),
  since: d.number().nullable(),
  viewer: d.string(),
  pinned: d.boolean(),
  owner_chat: d.string().nullable(),
})
type Desktop = Infer<typeof Desktop>
const Desktops = d.array(Desktop)

const DOT: Record<Desktop["state"], string> = { running: "bg-emerald-500", starting: "bg-amber-500", stopped: "bg-muted-foreground/40" }

function uptime(since: number, now: number) {
  const m = Math.max(0, Math.floor((now - since) / 60))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`
}

function Owner({ session }: { session: string }) {
  const title = useChatTitle(session)
  return (
    <a className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs hover:text-foreground" href={`#/c/${session}`} title={title || session}>
      <MessageSquareIcon className="size-3 shrink-0" />
      <span className="max-w-48 truncate">{title || "chat"}</span>
    </a>
  )
}

/** Settings > Desktops: Nako's virtual desktops, who owns each, and stop or purge. */
export function DesktopsSettings() {
  const [rows, setRows] = useState<Desktop[] | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [now, setNow] = useState(0)
  const reload = useRef<() => void>(() => {})
  useEffect(() => {
    const controller = new AbortController()
    const read = () => api<unknown>("/api/desktops", { signal: controller.signal })
      .then(raw => {
        setRows(Desktops.parse(raw))
        setNow(Date.now() / 1000)
        setError("")
        return null
      })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError((e as Error).message) })
    reload.current = () => void read()
    void read()
    const timer = setInterval(() => void read(), 10_000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [])
  const [purging, setPurging] = useState<Desktop | null>(null)
  const { phone } = useDrawer()
  const act = async (desk: Desktop, action: "stop" | "purge") => {
    setBusy(desk.name)
    try {
      await api(`/api/desktops/${encodeURIComponent(desk.name)}/${action}`, { method: "POST" })
      reload.current()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : (e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const purge = () => {
    const desk = purging
    setPurging(null)
    if (desk) void act(desk, "purge")
  }
  return (
    <div className="flex flex-col">
      {error && <p className="py-3 text-destructive text-sm" role="alert">{error}</p>}
      {rows && rows.length === 0 && <p className="py-10 text-center text-muted-foreground text-sm">No desktops.</p>}
      <ul className="divide-y">
        {rows?.map(desk => {
          const up = desk.state !== "stopped"
          return (
            <li className="flex min-w-0 items-center gap-2.5 py-3" data-desktop={desk.name} key={desk.name}>
              <span className={cn("size-2 shrink-0 rounded-full", DOT[desk.state])} title={desk.state} />
              <span className={cn("truncate text-sm", up ? "font-medium" : "text-muted-foreground")}>{desk.name}</span>
              {desk.pinned && <span className="text-muted-foreground text-xs">pinned</span>}
              {up && desk.since !== null && <span className="text-muted-foreground text-xs tabular-nums">{uptime(desk.since, now)}</span>}
              <span className="flex-1" />
              {desk.owner_chat && <Owner session={desk.owner_chat} />}
              {up && (
                <Button asChild className="size-7 shrink-0 text-muted-foreground" size="icon" title="Open" variant="outline">
                  <a aria-label={`Open ${desk.name}`} href={desk.viewer} rel="noreferrer" target="_blank"><ExternalLinkIcon className="size-3.5" /></a>
                </Button>
              )}
              {up && (
                <Button aria-label={`Stop ${desk.name}`} className="size-7 shrink-0 text-muted-foreground" disabled={busy === desk.name} onClick={() => void act(desk, "stop")} size="icon" title="Stop" variant="outline">
                  {busy === desk.name ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <SquareIcon className="size-2.5 fill-current" />}
                </Button>
              )}
              {!desk.pinned && (
                <Button aria-label={`Purge ${desk.name}`} className="size-7 shrink-0 text-muted-foreground" disabled={busy === desk.name} onClick={() => setPurging(desk)} size="icon" title="Purge" variant="outline">
                  <Trash2Icon className="size-3.5" />
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      <Dialog onOpenChange={open => !open && setPurging(null)} open={purging !== null}>
        <DialogContent className={phone ? SHEET : PANEL} onOpenAutoFocus={e => e.preventDefault()} showCloseButton={false}>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <DialogTitle className="font-medium text-base">Delete {purging?.name}?</DialogTitle>
              <DialogDescription className="text-xs">Its Chrome profile goes with it.</DialogDescription>
            </div>
            <DialogClose asChild>
              <Button aria-label="Close" className="rounded-full text-muted-foreground" size="icon-sm" variant="ghost"><XIcon /></Button>
            </DialogClose>
          </div>
          {phone ? (
            <SlideToConfirm key={purging?.name ?? ""} disabled={false} label="Slide to delete" onConfirm={purge} />
          ) : (
            <div className="flex justify-end gap-2">
              <DialogClose asChild><Button size="sm" variant="ghost">Cancel</Button></DialogClose>
              <Button onClick={purge} size="sm" variant="destructive">Delete</Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
