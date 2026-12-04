import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react"
import { usePromptInputController } from "@/components/ai-elements/prompt-input"
import type { Command } from "@/lib/types"
import { cn } from "@/lib/utils"

// The `/skill:name` before the caret, when it starts the text or follows whitespace.
function skillAt(text: string, caret: number) {
  const match = /(?:^|\s)\/skill:([a-z0-9_-]*)$/i.exec(text.slice(0, caret))
  if (!match) return null
  return { start: caret - match[1].length - "/skill:".length, typed: match[1].toLowerCase() }
}

// Skills whose name starts with what was typed come first, then ones that contain it.
function matching(skills: Command[], typed: string) {
  const starts: Command[] = []
  const contains: Command[] = []
  for (const skill of skills) {
    const at = skill.name.toLowerCase().indexOf(typed)
    if (at === 0) starts.push(skill)
    else if (at > 0) contains.push(skill)
  }
  return [...starts, ...contains]
}

// The `/skill:` menu above the composer, anywhere in the text. Same keys as the `/` and `@` menus.
export function useSkillMenu(commands: Command[]) {
  const { textInput } = usePromptInputController()
  const typed = textInput.value
  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const at = dismissed !== typed ? skillAt(typed, caret) : null
  const options = at ? matching(commands.filter(c => c.skill), at.typed) : []

  useEffect(() => setActive(0), [typed])

  const track = (e: SyntheticEvent<HTMLTextAreaElement>) => setCaret(e.currentTarget.selectionStart)

  // Swaps the typed `/skill:part` for the full name and returns where the caret goes after it.
  const pick = (skill: Command) => {
    if (!at) return caret
    const ref = `/skill:${skill.name}`
    const end = at.start + "/skill:".length + at.typed.length
    textInput.setInput(`${typed.slice(0, at.start)}${ref} ${typed.slice(end).replace(/^ /, "")}`)
    const after = at.start + ref.length + 1
    setCaret(after)
    setDismissed(null)
    return after
  }

  const onKeyDownCapture = (e: KeyboardEvent<HTMLTextAreaElement>, place: (textarea: HTMLTextAreaElement, at: number) => void) => {
    if (!options.length || e.nativeEvent.isComposing) return
    const handled = (run: () => void) => {
      e.preventDefault()
      e.stopPropagation()
      run()
    }
    if (e.key === "ArrowDown") handled(() => setActive(i => (i + 1) % options.length))
    else if (e.key === "ArrowUp") handled(() => setActive(i => (i - 1 + options.length) % options.length))
    else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      const textarea = e.currentTarget
      handled(() => place(textarea, pick(options[Math.min(active, options.length - 1)])))
    } else if (e.key === "Escape") handled(() => setDismissed(typed))
  }

  return { options, active, pick, track, onKeyDownCapture }
}

export function SkillMenu({ options, active, pick, onPicked }: { options: Command[]; active: number; pick: (c: Command) => number; onPicked: (caret: number) => void }) {
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" })
  }, [active])

  if (!options.length) return null
  return (
    <div className="mb-2 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-sm shadow-md" ref={list} role="listbox">
      {options.map((c, i) => (
        <button
          aria-selected={i === active}
          className={cn("flex w-full items-baseline gap-3 rounded-md px-2 py-1.5 text-left", i === active && "bg-accent")}
          data-index={i}
          key={c.name}
          onMouseDown={e => e.preventDefault()}
          onClick={() => onPicked(pick(c))}
          role="option"
          type="button"
        >
          <span className="shrink-0 font-medium">{c.name}</span>
          <span className="min-w-0 truncate text-muted-foreground text-xs">{c.description}</span>
        </button>
      ))}
    </div>
  )
}
