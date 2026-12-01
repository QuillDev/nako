import { useEffect, useRef, type ReactNode } from "react"
import { cn } from "@/lib/utils"

export function ComposerOptions<T>({ options, active, keyOf, rowClass, pick, children }: {
  options: T[]; active: number; keyOf: (option: T) => string; rowClass: string
  pick: (option: T) => void; children: (option: T) => ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" })
  }, [active])

  if (!options.length) return null
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rich popup options cannot use native <select>.
    <div className="mb-2 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-sm shadow-md" ref={list} role="listbox">
      {options.map((c, i) => (
        <button
          aria-selected={i === active}
          className={cn("flex w-full rounded-md px-2 py-1.5 text-left", rowClass, i === active && "bg-accent")}
          data-index={i}
          key={keyOf(c)}
          // Keep focus in the textarea, so typing carries on after a pick.
          onMouseDown={e => e.preventDefault()}
          onClick={() => pick(c)}
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rich popup option button.
          role="option"
          type="button"
        >
          {children(c)}
        </button>
      ))}
    </div>
  )
}
