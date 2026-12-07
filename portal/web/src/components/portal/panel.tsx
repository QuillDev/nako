import { useState } from "react"
import { ArrowRightIcon, XIcon } from "lucide-react"
import { Button, DialogClose } from "nakomponents"
import { cn } from "@/lib/utils"

// A bottom sheet on phones, a centered panel on wider screens.
export const PANEL = "gap-4 rounded-[22px] bg-card p-4 sm:max-w-[400px]"
export const SHEET = "gap-4 top-auto bottom-0 max-w-full translate-y-0 rounded-[22px] rounded-b-none bg-card p-4 pb-[max(1.75rem,env(safe-area-inset-bottom))] data-[state=open]:zoom-in-100 data-[state=closed]:zoom-out-100 data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom"

export function CloseButton() {
  return (
    <DialogClose asChild>
      <Button aria-label="Close" className="rounded-full text-muted-foreground" size="icon-sm" variant="ghost">
        <XIcon />
      </Button>
    </DialogClose>
  )
}

// Drag the knob to the end of the track to confirm; letting go early springs it back.
export function SlideToConfirm({ label, disabled, onConfirm }: { label: string; disabled: boolean; onConfirm: () => void }) {
  const [offset, setOffset] = useState(0)
  const [drag, setDrag] = useState<{ start: number; max: number } | null>(null)
  const done = (max: number, at: number) => {
    setDrag(null)
    if (at >= max * 0.9) {
      setOffset(max)
      onConfirm()
    } else setOffset(0)
  }
  return (
    <div className={cn("relative h-12 select-none rounded-full bg-muted touch-none", disabled && "opacity-50")} data-slide-to-confirm>
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center pl-10 text-muted-foreground text-sm" style={{ opacity: drag ? 1 - offset / drag.max : 1 }}>{label}</span>
      <button
        aria-label={label}
        className={cn("absolute top-1 left-1 flex size-10 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm", !drag && "transition-transform")}
        disabled={disabled}
        onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onConfirm() } }}
        onPointerDown={e => {
          const track = e.currentTarget.parentElement
          if (!track) return
          e.currentTarget.setPointerCapture(e.pointerId)
          setDrag({ start: e.clientX - offset, max: track.clientWidth - e.currentTarget.offsetWidth - 8 })
        }}
        onPointerMove={e => drag && setOffset(Math.min(drag.max, Math.max(0, e.clientX - drag.start)))}
        onPointerUp={() => drag && done(drag.max, offset)}
        onPointerCancel={() => { setDrag(null); setOffset(0) }}
        style={{ transform: `translateX(${offset}px)` }}
        type="button"
      >
        <ArrowRightIcon className="size-5" />
      </button>
    </div>
  )
}
