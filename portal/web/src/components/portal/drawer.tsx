// On a phone the chat list is a drawer over the open page: swipe right anywhere to pull
// it in, swipe left or tap outside to put it away. From md up the list sits beside the page,
// where its edge drags to resize and it collapses (Ctrl/Cmd+B, or dragging it nearly shut).
import {
  createContext,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { navigate } from "@/hooks/use-portal"
import { cn } from "@/lib/utils"

const PHONE = "(max-width: 767.98px)"
// Movement before a touch counts as a swipe or a scroll (below mobile browser scroll slop).
const SLOP = 6
// A flick this fast (px/ms) over FLICK_WINDOW ms and at least FLICK_DISTANCE px settles the drawer.
const FLICK = 0.15
const FLICK_WINDOW = 150
const FLICK_DISTANCE = 24
// Fraction of drawer width dragged to commit a slow swipe.
const COMMIT = 1 / 3

const WIDTH = { min: 220, max: 480, initial: 288, collapseBelow: 160 }

type Drawer = { phone: boolean; collapsed: boolean; toggle: () => void; show: () => void; go: (hash: string) => void }

const DrawerContext = createContext<Drawer>({ phone: false, collapsed: false, toggle: () => {}, show: () => {}, go: navigate })

export const useDrawer = () => useContext(DrawerContext)

function usePhone() {
  const [phone, setPhone] = useState(() => matchMedia(PHONE).matches)
  useEffect(() => {
    const query = matchMedia(PHONE)
    const onChange = () => setPhone(query.matches)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
  }, [])
  return phone
}

// True when something under the finger can still scroll the way the swipe is going,
// so code blocks and tables keep scrolling sideways instead of moving the drawer.
function scrollsSideways(target: EventTarget | null, root: HTMLElement, dx: number) {
  for (let el = target instanceof Element ? target : null; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth) continue
    const overflow = getComputedStyle(el).overflowX
    if (overflow !== "auto" && overflow !== "scroll") continue
    if (dx > 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true
  }
  return false
}

// Velocity (px/ms) over the last FLICK_WINDOW ms, stopping at any reversal (> 2px) so
// changing direction mid-drag reflects the final flick rather than the earlier pull.
function flickSpeed(samples: { offset: number; at: number }[], endAt: number) {
  const last = samples[samples.length - 1]
  if (!last || endAt - last.at > 100 || samples.length < 2) return 0
  let first = samples[samples.length - 2]
  let dir = Math.abs(last.offset - first.offset) > 2 ? Math.sign(last.offset - first.offset) : 0
  for (let i = samples.length - 3; i >= 0 && last.at - samples[i].at <= FLICK_WINDOW; i--) {
    const step = samples[i + 1].offset - samples[i].offset
    if (Math.abs(step) > 2) {
      const stepDir = Math.sign(step)
      if (dir !== 0 && stepDir !== dir) break
      dir = stepDir
    }
    first = samples[i]
  }
  const dt = last.at - first.at
  return dt > 0 ? (last.offset - first.offset) / dt : 0
}

const clamp = (width: number) => Math.min(WIDTH.max, Math.max(WIDTH.min, width))

function useDesktopSidebar() {
  const [width, setWidth] = useState(() => clamp(Number(localStorage.getItem("sidebar:width")) || WIDTH.initial))
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("sidebar:collapsed") === "1")
  const [dragging, setDragging] = useState(false)
  useEffect(() => localStorage.setItem("sidebar:width", String(width)), [width])
  useEffect(() => localStorage.setItem("sidebar:collapsed", collapsed ? "1" : "0"), [collapsed])
  const toggle = useCallback(() => setCollapsed(c => !c), [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault()
        toggle()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [toggle])

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const handle = e.currentTarget
    const left = handle.parentElement!.getBoundingClientRect().left
    handle.setPointerCapture(e.pointerId)
    setDragging(true)
    const move = (ev: PointerEvent) => {
      const next = ev.clientX - left
      if (next < WIDTH.collapseBelow) setCollapsed(true)
      else {
        setCollapsed(false)
        setWidth(clamp(next))
      }
    }
    const end = () => {
      setDragging(false)
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("pointerup", end)
      handle.removeEventListener("pointercancel", end)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("pointerup", end)
    handle.addEventListener("pointercancel", end)
  }

  const resizeWithKeyboard = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
    e.preventDefault()
    setWidth(value => clamp(value + (e.key === "ArrowLeft" ? -16 : 16)))
  }

  return { width, collapsed, dragging, toggle, startResize, resizeWithKeyboard, reset: () => setWidth(WIDTH.initial) }
}

const pushedDrawer = () => (history.state as { drawer?: boolean } | null)?.drawer === true

/**
 * The list is open on the list route, or after `show()` pushed a history entry for it,
 * so Back (Android's included) closes the drawer before it leaves the chat.
 */
export function DrawerLayout({ list, sidebar, children }: { list: boolean; sidebar: ReactNode; children: ReactNode }) {
  const phone = usePhone()
  const desk = useDesktopSidebar()
  const collapsed = !phone && desk.collapsed
  const [pushed, setPushed] = useState(pushedDrawer)
  const open = list || pushed
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const shadeRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const focusBeforeOpen = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const sync = () => setPushed(pushedDrawer())
    window.addEventListener("popstate", sync)
    window.addEventListener("hashchange", sync)
    return () => {
      window.removeEventListener("popstate", sync)
      window.removeEventListener("hashchange", sync)
    }
  }, [])

  const show = useCallback(() => {
    if (open) return
    history.pushState({ drawer: true }, "")
    setPushed(true)
  }, [open])

  const hide = useCallback(() => {
    if (pushed) history.back()
    else if (list) navigate("#/new")
  }, [pushed, list])

  // Picking something in the drawer takes the drawer's place in history.
  const go = useCallback(
    (hash: string) => {
      if (!pushed) return navigate(hash)
      if (location.hash === hash) return history.back()
      location.replace(hash)
    },
    [pushed],
  )

  const state = useRef({ open, show, hide })
  state.current = { open, show, hide }

  // Remember the trigger before React makes the underlying content inert.
  useEffect(() => {
    if (!phone || open) return
    const remember = () => { focusBeforeOpen.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }
    remember()
    document.addEventListener("focusin", remember)
    return () => document.removeEventListener("focusin", remember)
  }, [phone, open])

  useLayoutEffect(() => {
    const panel = panelRef.current
    const content = contentRef.current
    if (!phone || !open || !panel || !content) return
    const previous = focusBeforeOpen.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    const focusable = () => [...panel.querySelectorAll<HTMLElement>('a[href], button, input, textarea, select, [tabindex]:not([tabindex="-1"])')]
      .filter(el => !el.matches(':disabled') && !el.closest('[inert]') && el.getClientRects().length)
    ;(focusable()[0] ?? panel).focus()
    const keydown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === "Escape") {
        e.preventDefault()
        state.current.hide()
      } else if (e.key === "Tab") {
        const items = focusable()
        const first = items[0] ?? panel
        const last = items.at(-1) ?? panel
        if (!panel.contains(document.activeElement) || (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault()
          ;(e.shiftKey ? last : first).focus()
        }
      }
    }
    document.addEventListener("keydown", keydown)
    return () => {
      document.removeEventListener("keydown", keydown)
      // React may still be committing the inert change during cleanup.
      queueMicrotask(() => {
        if (previous?.isConnected && !previous.closest('[inert]')) previous.focus()
      })
    }
  }, [phone, open])

  useEffect(() => {
    const root = rootRef.current
    const panel = panelRef.current
    const shade = shadeRef.current
    if (!phone || !root || !panel || !shade) return
    let touch: {
      x: number
      y: number
      opened: boolean
      startOffset: number
      dragging: boolean
      offset: number
      samples: { offset: number; at: number }[]
    } | null = null

    const paint = (offset: number) => {
      const width = panel.offsetWidth
      panel.dataset.dragging = ""
      panel.style.transition = shade.style.transition = "none"
      panel.style.translate = `${offset - width}px 0`
      shade.style.opacity = String(offset / width)
    }
    const release = () => {
      delete panel.dataset.dragging
      panel.style.transition = shade.style.transition = panel.style.translate = shade.style.opacity = ""
    }
    // Animate to where the drawer ends up, then hand back to the class that matches the state.
    const settle = (opening: boolean) => {
      panel.style.transition = shade.style.transition = ""
      panel.style.translate = opening ? "0 0" : "-100% 0"
      shade.style.opacity = opening ? "1" : "0"
      panel.addEventListener("transitionend", release, { once: true })
      setTimeout(release, 400)
      if (opening !== state.current.open) (opening ? state.current.show : state.current.hide)()
    }

    const onStart = (e: TouchEvent) => {
      const target = e.target as Element
      touch = null
      if (e.touches.length !== 1 || target.closest("input, textarea, [contenteditable]")) return
      const { clientX: x, clientY: y } = e.touches[0]
      const opened = state.current.open
      const startOffset = opened ? panel.offsetWidth : 0
      touch = { x, y, opened, startOffset, dragging: false, offset: startOffset, samples: [{ offset: startOffset, at: e.timeStamp }] }
    }
    const onMove = (e: TouchEvent) => {
      if (!touch) return
      const dx = e.touches[0].clientX - touch.x
      const dy = e.touches[0].clientY - touch.y
      if (!touch.dragging) {
        if (!e.cancelable) {
          touch = null
          return
        }
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return
        const toward = touch.opened ? dx < 0 : dx > 0
        if (Math.abs(dx) <= Math.abs(dy) || !toward || scrollsSideways(e.target, root, dx)) {
          touch = null
          return
        }
        touch.dragging = true
      }
      if (e.cancelable) e.preventDefault()
      const width = panel.offsetWidth
      if (!width) return
      const offset = Math.min(width, Math.max(0, touch.startOffset + dx))
      touch.offset = offset
      touch.samples.push({ offset, at: e.timeStamp })
      const cutoff = e.timeStamp - FLICK_WINDOW
      while (touch.samples.length > 2 && touch.samples[0].at < cutoff) touch.samples.shift()
      paint(offset)
    }
    const onEnd = (e: TouchEvent) => {
      const done = touch
      touch = null
      if (!done?.dragging) return
      const speed = flickSpeed(done.samples, e.timeStamp)
      const width = panel.offsetWidth
      const moved = Math.abs(done.offset - done.startOffset)
      const flicking = moved >= FLICK_DISTANCE && Math.abs(speed) > FLICK
      const openNext = flicking
        ? speed > 0
        : done.opened
          ? done.offset > width * (1 - COMMIT)
          : done.offset > width * COMMIT
      settle(openNext)
    }

    root.addEventListener("touchstart", onStart, { passive: true })
    root.addEventListener("touchmove", onMove, { passive: false })
    root.addEventListener("touchend", onEnd)
    root.addEventListener("touchcancel", onEnd)
    return () => {
      root.removeEventListener("touchstart", onStart)
      root.removeEventListener("touchmove", onMove)
      root.removeEventListener("touchend", onEnd)
      root.removeEventListener("touchcancel", onEnd)
      release()
    }
  }, [phone])

  const drawer = useMemo(() => ({ phone, collapsed, toggle: desk.toggle, show, go }), [phone, collapsed, desk.toggle, show, go])

  return (
    <DrawerContext.Provider value={drawer}>
      <div className="relative flex h-dvh overflow-hidden" ref={rootRef}>
        <div
          className={cn(
            "relative flex max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-[85vw] max-md:max-w-sm max-md:transition-[translate] max-md:duration-200 max-md:ease-out max-md:motion-reduce:transition-none max-md:data-dragging:shadow-xl",
            "md:shrink-0 md:overflow-hidden md:transition-[width] md:duration-200 md:ease-out md:motion-reduce:transition-none",
            desk.dragging && "md:transition-none",
            open ? "max-md:shadow-xl" : "max-md:-translate-x-full",
          )}
          role={phone && open ? "dialog" : undefined}
          aria-modal={phone && open ? true : undefined}
          aria-label={phone && open ? "Chat list" : undefined}
          tabIndex={-1}
          inert={phone ? !open : collapsed}
          ref={panelRef}
          style={phone ? undefined : { width: collapsed ? 0 : desk.width }}
        >
          <div className="flex w-full md:shrink-0" style={phone ? undefined : { width: desk.width }}>
            {sidebar}
          </div>
          {!phone && (
            <div
              aria-label="Resize chat list"
              aria-orientation="vertical"
              aria-valuemin={WIDTH.min}
              aria-valuemax={WIDTH.max}
              aria-valuenow={desk.width}
              tabIndex={collapsed ? -1 : 0}
              onKeyDown={desk.resizeWithKeyboard}
              className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none transition-colors hover:bg-border data-dragging:bg-border"
              data-dragging={desk.dragging ? "" : undefined}
              onDoubleClick={desk.reset}
              onPointerDown={desk.startResize}
              role="separator"
            />
          )}
        </div>
        <div
          aria-hidden
          className={cn("fixed inset-0 z-30 bg-black/50 transition-opacity duration-200 motion-reduce:transition-none md:hidden", open ? "opacity-100" : "pointer-events-none opacity-0")}
          onClick={hide}
          ref={shadeRef}
        />
        <div className="contents" inert={phone && open} ref={contentRef}>{children}</div>
      </div>
    </DrawerContext.Provider>
  )
}
