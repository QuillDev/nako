import type { ComponentProps, ReactNode } from "react"
import { cn } from "@/lib/utils"

// A small rounded label: a colored square (a group's color, say) or an icon, then the text.
// `inline` sits in running text at the text's own size; `quiet` is the small muted form for controls.
type ChipProps = ComponentProps<"span"> & {
  color?: string
  icon?: ReactNode
  variant?: "inline" | "quiet"
}

export function Chip({ color, icon, variant = "inline", className, children, ...props }: ChipProps) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 rounded-full",
        variant === "inline" ? "bg-foreground/10 px-2 align-baseline font-medium leading-snug" : "h-6 bg-muted/75 px-2 text-[11px] text-muted-foreground",
        className,
      )}
      data-slot="chip"
      {...props}
    >
      {color !== undefined && (
        <span className={cn("shrink-0 rounded-[3px] bg-muted-foreground", variant === "inline" ? "size-2" : "size-1.5 rounded-full")} style={color ? { background: color } : undefined} />
      )}
      {icon}
      <span className="truncate">{children}</span>
    </span>
  )
}
