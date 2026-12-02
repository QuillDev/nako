import { CpuIcon, DatabaseZapIcon, MemoryStickIcon, type LucideIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { Popover } from "radix-ui"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { STATUS_DOT, useEnvironments } from "@/lib/environments"
import { CRITICAL_AT, gigabytes, loadWarning, type MachineLoad, useMachineLoad } from "@/lib/machine-load"
import type { Me } from "@/lib/types"
import { cn } from "@/lib/utils"

// How many of the biggest environments the popover lists.
const BIGGEST = 4
// Below this share of input tokens served from cache over six hours, a provider gets a warning.
const CACHE_WARN_BELOW = 0.95

type CacheWarning = { provider: string; label: string; rate: number }

const formatRate = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })

/** Providers whose cache hit rate over the past six hours fell below the warning line, lowest first. */
function useCacheWarnings(): CacheWarning[] {
  const [warnings, setWarnings] = useState<CacheWarning[]>([])
  useEffect(() => {
    const controller = new AbortController()
    const read = () => api<{ cacheRates6h?: { provider: string; rate: number }[]; providers?: { provider: string; label: string }[] }>("/api/model", { signal: controller.signal })
      .then(raw => setWarnings((raw?.cacheRates6h ?? [])
        .filter(item => item.rate < CACHE_WARN_BELOW)
        .sort((a, b) => a.rate - b.rate)
        .map(({ provider, rate }) => ({ provider, rate, label: raw.providers?.find(row => row.provider === provider)?.label || provider }))))
      .catch(() => {})
    const refresh = () => { if (document.visibilityState === "visible") void read() }
    void read()
    const timer = setInterval(refresh, 60_000)
    document.addEventListener("visibilitychange", refresh)
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", refresh) }
  }, [])
  return warnings
}

function CacheRow({ warning }: { warning: CacheWarning }) {
  return (
    <div className="flex items-center gap-2.5 text-sm">
      <DatabaseZapIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 flex-1">
        <div>Cache hit rate</div>
        <div className="truncate text-muted-foreground text-xs">{warning.label} · past 6h</div>
      </div>
      <span className="font-medium text-xs tabular-nums">{formatRate.format(warning.rate)}</span>
    </div>
  )
}

function tone(percent: number, warnAt: number) {
  return percent >= CRITICAL_AT ? "critical" : percent >= warnAt ? "warn" : "ok"
}

function Meter({ icon: Icon, label, detail, percent, warnAt }: { icon: LucideIcon; label: string; detail?: string; percent: number; warnAt: number }) {
  const level = tone(percent, warnAt)
  return (
    <div className="flex items-center gap-2.5 text-sm">
      <Icon className={cn("size-3.5 shrink-0", level === "critical" ? "text-destructive" : level === "warn" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")} />
      <div className="min-w-0 flex-1">
        <div>{label}</div>
        {detail && <div className="truncate text-muted-foreground text-xs tabular-nums">{detail}</div>}
      </div>
      <span className="font-medium text-xs tabular-nums">{percent}%</span>
    </div>
  )
}

function Details({ load, me, open, go }: { load: MachineLoad; me: Me | null; open: boolean; go: (hash: string) => void }) {
  const { data } = useEnvironments(open && Boolean(me?.environments), 10_000)
  const biggest = (data?.environments ?? [])
    .filter(env => env.status !== "stopped" && env.memory !== undefined)
    .sort((a, b) => (b.memory ?? 0) - (a.memory ?? 0))
    .slice(0, BIGGEST)
  // Only what's high; if both settled while the list is open, keep both rather than an empty list.
  const calm = load.memory.percent < load.warn_at && (load.cpu.percent ?? 0) < load.warn_at
  return (
    <div className="flex flex-col gap-3">
      {(calm || load.memory.percent >= load.warn_at) && <Meter
        icon={MemoryStickIcon}
        label="Memory"
        percent={load.memory.percent}
        detail={`${Math.round(load.memory.used / 1024 ** 3)} / ${Math.round(load.memory.total / 1024 ** 3)} GB`}
        warnAt={load.warn_at}
      />}
      {load.cpu.percent !== null && (calm || load.cpu.percent >= load.warn_at) && (
        <Meter icon={CpuIcon} label="CPU" percent={load.cpu.percent} warnAt={load.warn_at} />
      )}
      {biggest.length > 0 && (
        <div className="flex flex-col">
          <p className="pb-0.5 text-muted-foreground text-xs">Using the most</p>
          {biggest.map(env => (
            <div className="flex items-center gap-2 py-1 text-sm" key={env.name}>
              <span className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[env.status])} />
              <span className="min-w-0 flex-1 truncate">{env.name}</span>
              <span className="text-muted-foreground text-xs tabular-nums">{gigabytes(env.memory ?? 0)}</span>
            </div>
          ))}
        </div>
      )}
      {me?.environments && data && (
        <Button className="w-full" onClick={() => go("#/settings/environments")} size="sm" variant="outline">
          Open {data.title.toLowerCase()}
        </Button>
      )}
    </div>
  )
}

/** One outlined pill by Settings while anything needs a look (low cache hit rate, high memory or CPU): the first warning plus how many more; tapping it lists them all. */
export function LoadWarning({ me, go }: { me: Me | null; go: (hash: string) => void }) {
  const load = useMachineLoad(Boolean(me?.machine_load))
  const caches = useCacheWarnings()
  const [open, setOpen] = useState(false)
  const machine = loadWarning(load)
  const pills = [
    ...(machine ? [{ icon: machine.label === "CPU" ? CpuIcon : MemoryStickIcon, text: `${machine.label} ${machine.percent}%`, critical: machine.percent >= CRITICAL_AT }] : []),
    ...caches.map(cache => ({ icon: DatabaseZapIcon, text: `Cache ${formatRate.format(cache.rate)}`, critical: false })),
  ].sort((a, b) => Number(b.critical) - Number(a.critical))
  const first = pills[0]
  if (!first && !open) return null
  const Icon = first?.icon ?? MemoryStickIcon
  return (
    <Popover.Root onOpenChange={setOpen} open={open}>
      <Popover.Trigger
        aria-label={pills.map(pill => pill.text).join(", ") || "Warnings"}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-input px-2.5 font-medium text-xs tabular-nums shadow-xs hover:bg-accent"
      >
        <Icon className={cn("size-3.5", first?.critical ? "text-destructive" : "text-amber-600 dark:text-amber-400")} />
        {first?.text}
        {pills.length > 1 && <span className="text-muted-foreground">+{pills.length - 1}</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label="Warnings"
          className="z-50 flex w-[256px] max-w-[calc(100vw-1rem)] flex-col gap-3 rounded-xl border bg-popover p-3.5 shadow-lg"
          collisionPadding={8}
          onCloseAutoFocus={event => event.preventDefault()}
          onOpenAutoFocus={event => event.preventDefault()}
          side="top"
          sideOffset={8}
        >
          {caches.map(cache => <CacheRow key={cache.provider} warning={cache} />)}
          {load && (machine || !caches.length) && (
            <Details
              go={hash => {
                setOpen(false)
                go(hash)
              }}
              load={load}
              me={me}
              open={open}
            />
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
