import { BrainIcon, ChevronDownIcon } from "lucide-react"
import { cn, Collapsible, CollapsibleContent, CollapsibleTrigger } from "nakomponents"
import { memo, type ReactNode, useEffect, useRef, useState } from "react"
import { useMarkdown } from "@/lib/markdown"
import { Shimmer } from "./shimmer"

export function ThoughtHeader({ className, onClick, children }: { className?: string; onClick: () => void; children: ReactNode }) {
  return (
    <CollapsibleTrigger className={cn("group/thought flex w-full items-center gap-2 text-muted-foreground text-sm transition-colors hover:text-foreground", className)} onClick={onClick}>
      <BrainIcon className="size-4" />
      {children}
      <ChevronDownIcon className="size-4 rotate-0 transition-transform group-data-[state=open]/thought:rotate-180" />
    </CollapsibleTrigger>
  )
}

export const Reasoning = memo(function Reasoning({ isStreaming = false, children, onToggle }: { isStreaming?: boolean; children: string; onToggle: () => void }) {
  const markdown = useMarkdown()
  const start = useRef<number | null>(null)
  const [duration, setDuration] = useState<number>()
  useEffect(() => {
    if (isStreaming) start.current ??= Date.now()
    else if (start.current !== null) {
      setDuration(Math.ceil((Date.now() - start.current) / 1000))
      start.current = null
    }
  }, [isStreaming])
  return (
    <Collapsible className="not-prose">
      <ThoughtHeader onClick={onToggle}>
        {isStreaming || duration === 0 ? <Shimmer duration={1}>Thinking...</Shimmer> : <p>Thought for {duration === undefined ? "a few" : duration} seconds</p>}
      </ThoughtHeader>
      <CollapsibleContent className="pt-4 text-sm overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down text-muted-foreground outline-none">
        {markdown ? <markdown.Streamdown plugins={markdown.plugins}>{children}</markdown.Streamdown> : <div className="whitespace-pre-wrap">{children}</div>}
      </CollapsibleContent>
    </Collapsible>
  )
})
