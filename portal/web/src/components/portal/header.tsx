import { ChevronLeftIcon, ChevronRightIcon, ExternalLinkIcon, MenuIcon, XIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Button } from "nakomponents"
import { closeBubble, inBubble, openBubbleInApp } from "@/lib/bubble"
import { useDrawer } from "./drawer"

export function PageHeader({ title, back, children }: { title: ReactNode; back?: () => void; children?: ReactNode }) {
  const { show, collapsed, toggle } = useDrawer()
  return (
    <header className="flex items-center gap-1 px-2 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
      {/* A phone sub-page steps back to its parent instead of opening the chats. */}
      {back ? (
        <Button aria-label="Back" className="md:hidden" onClick={back} size="icon" variant="ghost">
          <ChevronLeftIcon />
        </Button>
      ) : (
        <Button aria-label="Chats" className="md:hidden" onClick={show} size="icon" variant="ghost">
          <MenuIcon />
        </Button>
      )}
      {collapsed && (
        <Button aria-label="Show chats" onClick={toggle} size="icon" title="Show chats (Ctrl+B)" variant="ghost">
          <ChevronRightIcon />
        </Button>
      )}
      <h2 className="min-w-0 flex-1 truncate px-2 font-medium text-sm leading-9">{title}</h2>
      {children}
      {inBubble && <BubbleControls />}
    </header>
  )
}

/** The floating panel's own buttons: open this page in the full app, or put the panel away. */
function BubbleControls() {
  return (
    <div className="flex items-center">
      <Button aria-label="Open in app" className="text-muted-foreground" onClick={openBubbleInApp} size="icon" variant="ghost">
        <ExternalLinkIcon />
      </Button>
      <Button aria-label="Close" className="text-muted-foreground" onClick={closeBubble} size="icon" variant="ghost">
        <XIcon />
      </Button>
    </div>
  )
}
