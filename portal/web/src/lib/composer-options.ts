import { useState, type KeyboardEvent } from "react"

export function useOptionCursor(text: string) {
  const [cursor, setCursor] = useState({ text, index: 0 })
  if (cursor.text !== text) setCursor({ text, index: 0 })
  const setActive = (step: (index: number) => number) => setCursor(c => ({ text, index: step(c.index) }))
  return { active: cursor.text === text ? cursor.index : 0, setActive }
}

export function optionKeys<T>(options: T[], { active, setActive }: ReturnType<typeof useOptionCursor>, pick: (option: T, textarea: HTMLTextAreaElement) => void, dismiss: () => void) {
  return (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!options.length || e.nativeEvent.isComposing) return
    const handled = (run: () => void) => {
      e.preventDefault()
      e.stopPropagation()
      run()
    }
    if (e.key === "ArrowDown") handled(() => setActive(i => (i + 1) % options.length))
    else if (e.key === "ArrowUp") handled(() => setActive(i => (i - 1 + options.length) % options.length))
    else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) handled(() => pick(options[Math.min(active, options.length - 1)], e.currentTarget))
    else if (e.key === "Escape") handled(dismiss)
  }
}

// Puts the caret after the inserted reference once React has written the new text.
export function placeCaret(textarea: HTMLTextAreaElement | null | undefined, at: number) {
  requestAnimationFrame(() => {
    textarea?.focus()
    textarea?.setSelectionRange(at, at)
  })
}
