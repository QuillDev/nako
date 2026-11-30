import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react"
import { usePromptInputController } from "@/components/ai-elements/prompt-input"
import { api } from "@/lib/api"
import { type PrItem, PR_TEXT, updatedMs, usePrs } from "@/lib/prs"
import { rememberGroups } from "@/lib/session-refs"
import { ChatGroup, type SessionRow } from "@/lib/types"
import { cn } from "@/lib/utils"
import { GitMergeIcon, GitPullRequestIcon } from "lucide-react"
import { GroupSwatch } from "./groups"

// A chat or a group the `@` menu can point at. Picking one writes the reference Nako reads:
// `@session:<id>` (the form chat links already use) or `@group:<id>`.
// A PR the tracker knows writes its GitHub address, which messages draw as the PR's chip.
type Mention = { key: string; label: string; ref: string; group?: ChatGroup; pr?: PrItem }

// The `@search` before the caret, when the `@` starts the text or follows whitespace. The search
// can hold spaces ("p ref"); the menu closes once nothing matches it. A picked tag isn't a search.
function mentionAt(text: string, caret: number) {
  const match = /(?:^|\s)@([^@\n]*)$/.exec(text.slice(0, caret))
  if (!match || /^(session|group):/.test(match[1])) return null
  return { start: caret - match[1].length - 1, typed: match[1] }
}

// Every word typed shows up somewhere in the name, any case: "p ref" and "refund" both find
// "Shop refunds". Names where each word starts a word of the name come first.
function matching(options: Mention[], typed: string) {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean)
  const found = options.filter(m => words.every(w => m.label.toLowerCase().includes(w)))
  const starts = (m: Mention) => words.every(w => m.label.toLowerCase().split(/\s+/).some(part => part.startsWith(w)))
  return [...found.filter(starts), ...found.filter(m => !starts(m))].slice(0, 30)
}

// The `@` menu above the composer: groups first, then chats newest first, then PRs (yours first). Same keys as the `/` menu.
export function useMentionMenu(enabled: boolean, session?: string) {
  const { textInput } = usePromptInputController()
  const typed = textInput.value
  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [all, setAll] = useState<Mention[] | null>(null)
  const { data: prData } = usePrs(false)
  const at = enabled && dismissed !== typed ? mentionAt(typed, caret) : null
  const prs = (prData?.prs ?? [])
    .toSorted((a, b) => Number(b.mine) - Number(a.mine) || updatedMs(b) - updatedMs(a))
    .map(pr => ({ key: `p:${pr.key}`, label: `#${pr.number} ${pr.title}`, ref: pr.url, pr }))
  const options = at && all ? matching([...all, ...prs], at.typed) : []

  useEffect(() => setActive(0), [typed])

  // Read the lists once a menu opens, so the composer doesn't redraw on every sidebar change.
  const open = Boolean(at)
  useEffect(() => {
    if (!open) return
    let live = true
    Promise.all([api<unknown>("/api/groups"), api<SessionRow[]>("/api/sessions")])
      .then(([groups, sessions]) => {
        if (!live) return
        const known = ChatGroup.array().parse(groups)
        rememberGroups(known)
        const g = known.map(group => ({ key: `g:${group.id}`, label: group.name, ref: `@group:${group.id}`, group }))
        const s = [...sessions]
          .filter(r => r.id !== session && !r.notifications && !r.reviews && !r.machine)
          .sort((a, b) => b.started_at - a.started_at)
          .map(r => ({ key: `s:${r.id}`, label: r.title || r.id, ref: `@session:${r.id}` }))
        setAll([...g, ...s])
      })
      .catch(() => {})
    return () => { live = false }
  }, [open, session])

  const track = (e: SyntheticEvent<HTMLTextAreaElement>) => setCaret(e.currentTarget.selectionStart)

  // Swaps the typed `@word` for the reference and returns where the caret goes after it.
  const pick = (m: Mention) => {
    if (!at) return caret
    const end = at.start + 1 + at.typed.length
    textInput.setInput(`${typed.slice(0, at.start)}${m.ref} ${typed.slice(end).replace(/^ /, "")}`)
    const after = at.start + m.ref.length + 1
    setCaret(after)
    setDismissed(null)
    return after
  }

  const onKeyDownCapture = (e: KeyboardEvent<HTMLTextAreaElement>) => {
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
      handled(() => placeCaret(textarea, pick(options[Math.min(active, options.length - 1)])))
    } else if (e.key === "Escape") handled(() => setDismissed(typed))
  }

  return { options, active, pick, track, onKeyDownCapture }
}

// Puts the caret after the inserted reference once React has written the new text.
export function placeCaret(textarea: HTMLTextAreaElement | null | undefined, at: number) {
  requestAnimationFrame(() => {
    textarea?.focus()
    textarea?.setSelectionRange(at, at)
  })
}

export function MentionMenu({ options, active, pick, onPicked }: { options: Mention[]; active: number; pick: (m: Mention) => number; onPicked: (caret: number) => void }) {
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" })
  }, [active])

  if (!options.length) return null
  return (
    <div className="mb-2 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-sm shadow-md" ref={list} role="listbox">
      {options.map((o, i) => (
        <button
          aria-selected={i === active}
          className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left", i === active && "bg-accent")}
          data-index={i}
          key={o.key}
          onMouseDown={e => e.preventDefault()}
          onClick={() => onPicked(pick(o))}
          role="option"
          type="button"
        >
          {o.group ? (
            <GroupSwatch color={o.group.color} />
          ) : o.pr ? (
            (o.pr.status === "merged" ? <GitMergeIcon className={cn("size-3.5 shrink-0", PR_TEXT[o.pr.status])} /> : <GitPullRequestIcon className={cn("size-3.5 shrink-0", PR_TEXT[o.pr.status])} />)
          ) : (
            <span className="size-2.5 shrink-0" />
          )}
          <span className="min-w-0 truncate">{o.label}</span>
        </button>
      ))}
    </div>
  )
}
