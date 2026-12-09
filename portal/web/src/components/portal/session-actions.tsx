// Rename, pin, group, snooze and archive for one chat: the sidebar's
// right-click / long-press menu offers these actions.
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CalendarDaysIcon,
  ClockIcon,
  FolderIcon,
  type LucideIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SunIcon,
  SunriseIcon,
} from "lucide-react"
import { useCallback, useMemo, useRef, useState } from "react"
import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input } from "nakomponents"
import type { Portal } from "@/hooks/use-portal"
import { formatSnoozeTime, snoozePresets, type SnoozePreset } from "@/lib/times"
import type { ChatGroup } from "@/lib/types"
import { useDrawer } from "./drawer"
import { CloseButton, PANEL, SHEET } from "./panel"

export type SessionAction = { label: string; icon: LucideIcon; run: () => void }

// What the menus call. Every function keeps its identity, so menus can skip rendering again.
export type ChatActions = Pick<Portal, "pin" | "archive"> & {
  rename: (session: string) => void
  group: (session: string) => void
  snooze: (session: string) => void
  setLead?: (groupId: string, session: string | null) => void
}

export function sessionActions(
  { pin, archive, rename, group, snooze, setLead }: ChatActions,
  session: string,
  pinned: boolean,
  chatGroup?: ChatGroup | null,
): SessionAction[] {
  const leadAction: SessionAction[] =
    chatGroup && setLead
      ? chatGroup.lead_session === session
        ? [{ label: "Clear main chat", icon: ArrowDownIcon, run: () => setLead(chatGroup.id, null) }]
        : [{ label: "Set as main chat", icon: ArrowUpIcon, run: () => setLead(chatGroup.id, session) }]
      : []
  return [
    { label: "Rename", icon: PencilIcon, run: () => rename(session) },
    { label: pinned ? "Unpin" : "Pin", icon: pinned ? PinOffIcon : PinIcon, run: () => pin(session, !pinned) },
    { label: "Move to group…", icon: FolderIcon, run: () => group(session) },
    ...leadAction,
    { label: "Snooze…", icon: ClockIcon, run: () => snooze(session) },
    { label: "Archive", icon: ArchiveIcon, run: () => archive(session) },
  ]
}

const PRESET_ICON: Record<SnoozePreset["id"], LucideIcon> = {
  "1h": ClockIcon,
  later: SunIcon,
  tomorrow: SunriseIcon,
  "next-week": CalendarDaysIcon,
}

const pad2 = (n: number) => String(n).padStart(2, "0")

function localDateInput(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function localTimeInput(d: Date) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** The chat being snoozed, if any, and the modal/sheet that picks when it wakes up. */
export function useSnoozeDialog(portal: Pick<Portal, "snooze">) {
  const { phone } = useDrawer()
  const [target, setTarget] = useState<string | null>(null)
  const [openedAt, setOpenedAt] = useState(() => new Date())
  const [dateStr, setDateStr] = useState("")
  const [timeStr, setTimeStr] = useState("")
  const [err, setErr] = useState("")

  const start = useCallback((session: string) => {
    const now = new Date()
    const defaultWake = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0)
    setOpenedAt(now)
    setDateStr(localDateInput(defaultWake))
    setTimeStr(localTimeInput(defaultWake))
    setErr("")
    setTarget(session)
  }, [])

  const presets = useMemo(() => snoozePresets(openedAt), [openedAt])

  const pickUntil = (until: number) => {
    if (!target) return
    const session = target
    setTarget(null)
    void portal.snooze(session, until)
  }

  const dialog = (
    <Dialog onOpenChange={open => !open && setTarget(null)} open={target !== null}>
      <DialogContent
        className={phone ? SHEET : PANEL}
        data-snooze-dialog
        onOpenAutoFocus={e => e.preventDefault()}
        showCloseButton={false}
      >
        <div className="flex items-center justify-between gap-2 pl-1">
          <DialogTitle className="font-semibold text-[15px]">Snooze chat</DialogTitle>
          <CloseButton />
        </div>
        <div className="flex flex-col gap-0.5">
          {presets.map(preset => {
            const Icon = PRESET_ICON[preset.id]
            return (
              <button
                className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2.5 text-left text-sm hover:bg-accent"
                key={preset.id}
                onClick={() => pickUntil(preset.until)}
                type="button"
              >
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">{preset.label}</span>
                <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                  {formatSnoozeTime(preset.until, openedAt)}
                </span>
              </button>
            )
          })}
        </div>
        <div className="h-px bg-border" />
        <form
          className="flex flex-col gap-2.5"
          onSubmit={e => {
            e.preventDefault()
            if (!dateStr || !timeStr) {
              setErr("Pick a date and time.")
              return
            }
            const parsed = new Date(`${dateStr}T${timeStr}`)
            const unix = Math.floor(parsed.getTime() / 1000)
            if (!Number.isFinite(unix) || unix <= Math.floor(Date.now() / 1000)) {
              setErr("Pick a time in the future.")
              return
            }
            pickUntil(unix)
          }}
        >
          <span className="pl-1 text-muted-foreground text-xs">Pick a time</span>
          <div className="flex items-center gap-2">
            <input
              aria-label="Wake date"
              className="h-9 min-w-0 flex-1 rounded-[10px] border border-input bg-background px-2.5 text-[13px] text-foreground tabular-nums outline-none"
              min={localDateInput(openedAt)}
              onChange={e => {
                setDateStr(e.target.value)
                setErr("")
              }}
              type="date"
              value={dateStr}
            />
            <input
              aria-label="Wake time"
              className="h-9 w-[124px] shrink-0 rounded-[10px] border border-input bg-background px-2.5 text-[13px] text-foreground tabular-nums outline-none"
              onChange={e => {
                setTimeStr(e.target.value)
                setErr("")
              }}
              type="time"
              value={timeStr}
            />
            <Button className="h-9 shrink-0 rounded-full px-4" type="submit">
              Snooze
            </Button>
          </div>
          {err && <p className="pl-1 text-destructive text-xs" role="alert">{err}</p>}
        </form>
      </DialogContent>
    </Dialog>
  )
  return { start, dialog }
}

/** The chat being renamed, if any, and the dialog that renames it. */
export function useRenameDialog(portal: Pick<Portal, "rename" | "sessions" | "snoozed"> & { current: Pick<NonNullable<Portal["current"]>, "session" | "title"> | null }) {
  const [target, setTarget] = useState<{ session: string; title: string } | null>(null)
  const latest = useRef(portal)
  latest.current = portal
  const start = useCallback((session: string) => {
    const { current, sessions, snoozed } = latest.current
    const title = current?.session === session
      ? current.title
      : sessions.find(s => s.id === session)?.title ?? snoozed.find(s => s.id === session)?.title
    setTarget({ session, title: title || "" })
  }, [])
  const dialog = (
    <Dialog onOpenChange={open => !open && setTarget(null)} open={target !== null}>
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={e => {
            e.preventDefault()
            if (target && target.title.trim()) portal.rename(target.session, target.title.trim())
            setTarget(null)
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename chat</DialogTitle>
          </DialogHeader>
          <Input aria-label="Title" autoFocus onChange={e => setTarget(t => t && { ...t, title: e.target.value })} value={target?.title ?? ""} />
          <DialogFooter>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
  return { start, dialog }
}
