import { LoaderCircleIcon, MessageSquareIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, Input } from "nakomponents"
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
  owner_chat: d.string().nullable(),
})
type Desktop = Infer<typeof Desktop>
const Desktops = d.array(Desktop)

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/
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
    <a className="inline-flex min-w-0 items-center gap-1 text-muted-foreground text-xs hover:text-foreground" href={`#/c/${session}`} title={title || session}>
      <MessageSquareIcon className="size-3 shrink-0" />
      <span className="max-w-52 truncate">{title || "chat"}</span>
    </a>
  )
}

/** Settings > Desktops: Nako's virtual desktops, who owns each, and create, start, stop or purge. */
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
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState("")
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState("")
  const { phone } = useDrawer()
  const act = async (desk: Desktop, action: "start" | "stop" | "purge") => {
    setBusy(desk.name)
    setError("")
    try {
      await api(`/api/desktops/${encodeURIComponent(desk.name)}/${action}`, { method: "POST" })
      reload.current()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : (e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const create = async () => {
    const name = newName.trim().toLowerCase()
    if (!NAME.test(name)) {
      setCreateError("Use lowercase letters, numbers, and dashes.")
      return
    }
    setCreateBusy(true)
    setCreateError("")
    try {
      await api("/api/desktops", { method: "POST", body: { name } })
      setCreating(false)
      setNewName("")
      reload.current()
    } catch (e) {
      setCreateError(e instanceof ApiError ? e.message : (e as Error).message)
    } finally {
      setCreateBusy(false)
    }
  }
  const purge = () => {
    const desk = purging
    setPurging(null)
    if (desk) void act(desk, "purge")
  }
  const normalized = newName.trim().toLowerCase()
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-end">
        <Button onClick={() => { setNewName(""); setCreateError(""); setCreating(true) }} size="sm" variant="secondary">
          <PlusIcon className="size-3.5" />
          New
        </Button>
      </div>
      {error && <p className="py-2 text-destructive text-sm" role="alert">{error}</p>}
      {rows && rows.length === 0 && <p className="py-10 text-center text-muted-foreground text-sm">No desktops.</p>}
      <ul className="flex flex-col gap-0.5">
        {rows?.map(desk => {
          const up = desk.state !== "stopped"
          const isBusy = busy === desk.name
          const statusText = desk.state === "starting"
            ? "starting"
            : up
              ? (desk.since !== null ? `running · ${uptime(desk.since, now)}` : "running")
              : "stopped"
          return (
            <li className="flex min-w-0 items-center gap-3 rounded-md px-2 py-2.5 transition-colors hover:bg-accent/50" data-desktop={desk.name} key={desk.name}>
              <span className={cn("size-2 shrink-0 self-start mt-1.5 rounded-full", DOT[desk.state])} title={desk.state} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className={cn("truncate text-sm", up ? "font-medium" : "text-muted-foreground")}>{desk.name}</span>
                <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                  <span className={cn("shrink-0 tabular-nums", desk.state === "starting" && "text-amber-500")}>{statusText}</span>
                  {desk.owner_chat && (
                    <>
                      <span className="text-muted-foreground/50">·</span>
                      <Owner session={desk.owner_chat} />
                    </>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {up && desk.viewer && (
                  <Button asChild className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" size="sm" variant="ghost">
                    <a aria-label={`Open ${desk.name}`} href={desk.viewer} rel="noreferrer" target="_blank">Open</a>
                  </Button>
                )}
                {up ? (
                  <Button aria-label={`Stop ${desk.name}`} className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" disabled={isBusy} onClick={() => void act(desk, "stop")} size="sm" variant="ghost">
                    {isBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : "Stop"}
                  </Button>
                ) : (
                  <Button aria-label={`Start ${desk.name}`} className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" disabled={isBusy} onClick={() => void act(desk, "start")} size="sm" variant="ghost">
                    {isBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : "Start"}
                  </Button>
                )}
                <Button aria-label={`Delete ${desk.name}`} className="size-7 text-muted-foreground hover:text-destructive" disabled={isBusy} onClick={() => setPurging(desk)} size="icon" title="Delete" variant="ghost">
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
      <Dialog onOpenChange={open => !open && !createBusy && setCreating(false)} open={creating}>
        <DialogContent className={phone ? SHEET : PANEL} showCloseButton={false}>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <DialogTitle className="font-medium text-base">New desktop</DialogTitle>
            </div>
            <DialogClose asChild>
              <Button aria-label="Close" className="rounded-full text-muted-foreground" disabled={createBusy} size="icon-sm" variant="ghost"><XIcon /></Button>
            </DialogClose>
          </div>
          <form className="flex flex-col gap-3" onSubmit={e => { e.preventDefault(); void create() }}>
            <Input
              aria-label="Desktop name"
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              disabled={createBusy}
              onChange={e => { setNewName(e.target.value); setCreateError("") }}
              placeholder="e.g. billing"
              spellCheck={false}
              value={newName}
            />
            {createError && <p className="text-destructive text-xs" role="alert">{createError}</p>}
            <div className="flex justify-end gap-2">
              <DialogClose asChild><Button disabled={createBusy} size="sm" variant="ghost" type="button">Cancel</Button></DialogClose>
              <Button disabled={createBusy || !normalized} size="sm" type="submit">
                {createBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : "Create"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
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
