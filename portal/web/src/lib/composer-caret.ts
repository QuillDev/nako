/** Puts the caret at a place in the plain text; a place inside a chip goes after it. */
export function placeAt(el: HTMLElement, at: number) {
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
