import { optionKeys, useOptionCursor } from "@/lib/composer-options"
import { ComposerOptions } from "./composer-options"
import { useState } from "react"
import { usePromptInputController } from "@/components/ai-elements/prompt-input"
import type { Command } from "@/lib/types"

// `/` at the start, then a bare name and whitespace or the end: what Hermes treats as a command.
// `/usr/local` (a second slash) is prose.
export const isCommand = (text: string) => /^\/[^\s/]*(?:\s|$)/.test(text.trim())

// Commands whose name starts with what was typed come first, then ones that contain it.
function matching(commands: Command[], typed: string) {
  const needle = typed.slice(1).toLowerCase()
  const name = (c: Command) => c.name.slice(1).toLowerCase()
  return [...commands.filter(c => name(c).startsWith(needle)), ...commands.filter(c => !name(c).startsWith(needle) && name(c).includes(needle))]
}

// The `/` menu above the composer. Returns the list to render and a key handler for the textarea:
// arrows move, Tab or Enter fills the command in, Escape closes it until the text changes.
export function useSlashMenu(commands: Command[]) {
  const { textInput } = usePromptInputController()
  const typed = textInput.value
  const cursor = useOptionCursor(typed)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const naming = /^\/\S*$/.test(typed) && dismissed !== typed
  const options = naming ? matching(commands, typed) : []

  const pick = (command: Command) => {
    textInput.setInput(`${command.name} `)
    setDismissed(null)
  }

  const onKeyDownCapture = optionKeys(options, cursor, pick, () => setDismissed(typed))
  return { options, active: cursor.active, pick, onKeyDownCapture }
}

export function SlashMenu({ options, active, pick, onPicked }: { options: Command[]; active: number; pick: (c: Command) => void; onPicked: () => void }) {
  return <ComposerOptions active={active} options={options} keyOf={c => c.name} rowClass="items-baseline gap-3" pick={c => { pick(c); onPicked() }}>
    {c => <>
      <span className="shrink-0 font-medium">{c.name}</span>
      <span className="min-w-0 truncate text-muted-foreground text-xs">{c.description}</span>
    </>}
  </ComposerOptions>
}
