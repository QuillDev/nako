// The composer's text box. It holds the same plain text a textarea would (what gets sent and
// saved as the draft), but draws each `@group:<id>` and `@session:<id>` in it as a chip with the
// group's or chat's name. A chip is one piece: the caret steps over it and Backspace removes it whole.
import { type ClipboardEvent, type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react"
import { usePromptInputAttachments, usePromptInputController } from "@/components/ai-elements/prompt-input"
import { api } from "@/lib/api"
import { chatTitleOf, groupRefOf, MENTION, rememberGroups, shortId, subscribeGroups, subscribeTitles } from "@/lib/session-refs"
import { ChatGroup, type GroupColor } from "@/lib/types"
import { cn } from "@/lib/utils"
import { GROUP_HEX } from "./groups"

// A reference followed by whitespace is finished: typing one by hand turns it into a chip then.
const FINISHED = /(?<![\w/])@(session|group):[\w.-]+\s/

function chip(kind: string, id: string, ref: string) {
  const el = document.createElement("span")
  el.contentEditable = "false"
  el.dataset.ref = ref
  el.className = "mx-px inline-flex max-w-60 items-center gap-1.5 rounded-full bg-foreground/10 px-2 align-baseline font-medium leading-snug"
  const group = kind === "group" ? groupRefOf(id) : undefined
  if (kind === "group") {
    const swatch = document.createElement("span")
    swatch.className = "size-2 shrink-0 rounded-[3px] bg-muted-foreground"
    const color = group && GROUP_HEX[group.color as GroupColor]
    if (color) swatch.style.background = color
    el.append(swatch)
  }
  const label = document.createElement("span")
  label.className = "truncate"
  label.textContent = (kind === "group" ? group?.name : chatTitleOf(id)) || shortId(id)
  el.append(label)
  return el
}

function render(el: HTMLElement, value: string) {
  const nodes: Node[] = []
  let at = 0
  for (const m of value.matchAll(MENTION)) {
    if (m.index > at) nodes.push(document.createTextNode(value.slice(at, m.index)))
    nodes.push(chip(m[1], m[2], m[0]))
    at = m.index + m[0].length
  }
  if (at < value.length) nodes.push(document.createTextNode(value.slice(at)))
  // A last empty line only takes up room with something on it.
  if (value.endsWith("\n")) nodes.push(Object.assign(document.createElement("br"), { dataset: { end: "" } }))
  el.replaceChildren(...nodes)
}

function serialize(root: Node): string {
  let out = ""
  root.childNodes.forEach((node, i) => {
    if (node.nodeType === Node.TEXT_NODE) out += (node as Text).data
    else if (node instanceof HTMLElement) {
      if (node.dataset.ref) out += node.dataset.ref
      else if (node.tagName === "BR") out += "end" in node.dataset ? "" : "\n"
      else out += (i && /^(DIV|P)$/.test(node.tagName) ? "\n" : "") + serialize(node)
    }
  })
  return out
}

function selectionIn(el: HTMLElement) {
  const sel = getSelection()
  if (!sel?.rangeCount) return null
  const range = sel.getRangeAt(0)
  return el.contains(range.startContainer) && el.contains(range.endContainer) ? range : null
}

/** Where the caret is, counted in the plain text. */
function offsets(el: HTMLElement) {
  const range = selectionIn(el)
  if (!range) {
    const end = serialize(el).length
    return { start: end, end }
  }
  const upTo = (node: Node, offset: number) => {
    const r = document.createRange()
    r.selectNodeContents(el)
    r.setEnd(node, offset)
    return serialize(r.cloneContents()).length
  }
  return { start: upTo(range.startContainer, range.startOffset), end: upTo(range.endContainer, range.endOffset) }
}

/** Puts the caret at a place in the plain text; a place inside a chip goes after it. */
function placeAt(el: HTMLElement, at: number) {
  const range = document.createRange()
  let left = at
  let placed = false
  for (const node of el.childNodes) {
    const html = node instanceof HTMLElement ? node : null
    if (html && "end" in html.dataset) break
    const size = node.nodeType === Node.TEXT_NODE ? (node as Text).length : html?.dataset.ref ? html.dataset.ref.length : 1
    if (left <= size || (html && left < size)) {
      if (node.nodeType === Node.TEXT_NODE) range.setStart(node, left)
      else if (left === 0) range.setStartBefore(node)
      else range.setStartAfter(node)
      placed = true
      break
    }
    left -= size
  }
  if (!placed) {
    const end = el.querySelector("br[data-end]")
    if (end) range.setStartBefore(end)
    else {
      range.selectNodeContents(el)
      range.collapse(false)
    }
  }
  range.collapse(true)
  const sel = getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

/** Focuses the composer box and puts the caret at a place in its text, once React has drawn it. */
export function placeCaret(el: HTMLElement | null | undefined, at: number) {
  requestAnimationFrame(() => {
    if (!el) return
    el.focus()
    placeAt(el, at)
  })
}

type MentionInputProps = {
  className?: string
  placeholder?: string
  onKeyDownCapture?: (e: KeyboardEvent<HTMLDivElement>) => void
  onCaret?: (at: number) => void
}

export function MentionInput({ className, placeholder, onKeyDownCapture, onCaret }: MentionInputProps) {
  const { textInput } = usePromptInputController()
  const attachments = usePromptInputAttachments()
  const box = useRef<HTMLDivElement>(null)
  const shown = useRef<string | null>(null)
  const composing = useRef(false)
  const [, redraw] = useState(0)

  const set = (value: string, caret?: number) => {
    const el = box.current
    if (!el) return
    shown.current = value
    render(el, value)
    if (caret !== undefined) placeAt(el, caret)
    textInput.setInput(value)
    onCaret?.(caret ?? value.length)
  }

  const insert = (text: string) => {
    const el = box.current
    if (!el) return
    const value = serialize(el)
    const { start, end } = offsets(el)
    set(value.slice(0, start) + text + value.slice(end), start + text.length)
  }

  // Text set from outside (a pick in the `@` menu, a sent message clearing it, a saved draft).
  useLayoutEffect(() => {
    const el = box.current
    if (!el || shown.current === textInput.value) return
    shown.current = textInput.value
    render(el, textInput.value)
  }, [textInput.value])

  // Chips drawn before the group or chat list arrived pick up its names and colors.
  useEffect(() => {
    const again = () => redraw(n => n + 1)
    const off = [subscribeGroups(again), subscribeTitles(again)]
    return () => off.forEach(f => f())
  }, [])
  // A group no chat in the list belongs to (a saved draft, a hand-typed tag) needs the group list.
  const unknownGroup = [...textInput.value.matchAll(MENTION)].some(m => m[1] === "group" && !groupRefOf(m[2]))
  useEffect(() => {
    if (!unknownGroup) return
    api<unknown>("/api/groups").then(groups => rememberGroups(ChatGroup.array().parse(groups))).catch(() => {})
  }, [unknownGroup])
  useLayoutEffect(() => {
    const el = box.current
    if (!el || shown.current === null) return
    const focused = selectionIn(el) ? offsets(el).end : null
    render(el, shown.current)
    if (focused !== null) placeAt(el, focused)
  })

  useEffect(() => {
    const el = box.current
    if (!el) return
    // Enter and the phone keyboard's return add a plain newline, never a new block.
    const beforeInput = (e: InputEvent) => {
      if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") {
        e.preventDefault()
        insert("\n")
      }
    }
    const caret = () => {
      if (selectionIn(el)) onCaret?.(offsets(el).end)
    }
    el.addEventListener("beforeinput", beforeInput)
    document.addEventListener("selectionchange", caret)
    return () => {
      el.removeEventListener("beforeinput", beforeInput)
      document.removeEventListener("selectionchange", caret)
    }
  })

  const onInput = () => {
    const el = box.current
    if (!el) return
    const value = serialize(el)
    shown.current = value
    textInput.setInput(value)
    const loose = [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && FINISHED.test((n as Text).data))
    if (!value) el.replaceChildren()
    else if (loose && !composing.current) {
      const at = offsets(el).end
      render(el, value)
      placeAt(el, at)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !composing.current && !matchMedia("(pointer: coarse)").matches) {
      e.preventDefault()
      const form = e.currentTarget.closest("form")
      const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]')
      if (!submit?.disabled) form?.requestSubmit()
      return
    }
    if (e.key === "Backspace" && !textInput.value && attachments.files.length) {
      e.preventDefault()
      const last = attachments.files.at(-1)
      if (last) attachments.remove(last.id)
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const files = [...e.clipboardData.items].flatMap(item => (item.kind === "file" ? [item.getAsFile()] : [])).filter(f => f !== null)
    e.preventDefault()
    if (files.length) attachments.add(files)
    else insert(e.clipboardData.getData("text/plain"))
  }

  return (
    <div
      aria-label={placeholder}
      aria-multiline
      className={cn(
        "max-h-48 min-h-16 flex-1 cursor-text overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-base outline-none md:text-sm",
        "empty:before:pointer-events-none empty:before:text-muted-foreground empty:before:content-[attr(data-placeholder)]",
        className,
      )}
      contentEditable="plaintext-only"
      data-composer-input
      data-placeholder={placeholder}
      data-slot="input-group-control"
      enterKeyHint="send"
      onCompositionEnd={() => {
        composing.current = false
        onInput()
      }}
      onCompositionStart={() => { composing.current = true }}
      onInput={onInput}
      onKeyDown={onKeyDown}
      onKeyDownCapture={onKeyDownCapture}
      onPaste={onPaste}
      ref={box}
      // A textarea can't hold the chips; this box is one, so it says so.
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
      role="textbox"
      suppressContentEditableWarning
      tabIndex={0}
    />
  )
}
