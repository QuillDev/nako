import { Lexer, walkTokens } from "marked"
import type { Element, Root, RootContent } from "hast"

// `https://github.com/<owner>/<repo>/pull/<n>`, with an optional trailing path, query or anchor.
export const PR_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]]*)?/g
const PR_REF = /(?<![\w/#@])(?:([\w.-]+\/[\w.-]+))?#(\d+)(?![\w/])/g
const PR_LINK = new RegExp(`^${PR_URL.source}$`, "i")

export function prOf(href: string | undefined) {
  const match = href?.match(PR_LINK)
  return match ? { repo: match[1], number: Number(match[2]) } : null
}

export type PrRepos = Map<number, string | null>

export function validPr(repo: string, number: number) {
  return /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo) && Number.isSafeInteger(number) && number > 0
}

export function rememberPr(repos: PrRepos, repo: string, number: number) {
  if (!validPr(repo, number)) return
  const previous = repos.get(number)
  if (previous === undefined) repos.set(number, repo)
  else if (previous !== null && previous.toLowerCase() !== repo.toLowerCase()) repos.set(number, null)
}

// Collect evidence across the whole reply before Streamdown renders it a block at a time.
export function collectPrs(repos: PrRepos, text: string) {
  if (!text.includes("#") && !text.includes("github.com")) return
  walkTokens(Lexer.lex(text), token => {
    if (token.type === "link") {
      const pr = prOf(token.href)
      if (pr) rememberPr(repos, pr.repo, pr.number)
    } else if (token.type === "text" && !token.tokens) {
      for (const [, repo, number] of token.text.matchAll(PR_REF)) {
        if (repo) rememberPr(repos, repo, Number(number))
      }
    }
  })
}

// Run on parsed prose. Existing links, inline code, and code fences are never rewritten.
function markPrRefs(parent: Root | Element) {
  if (parent.type === "element" && /^(a|code|pre|button)$/.test(parent.tagName)) return
  const children = (parent.children as RootContent[]).flatMap((child): RootContent[] => {
    if (child.type === "element") markPrRefs(child)
    if (child.type !== "text" || !child.value.includes("#")) return [child]
    const parts: RootContent[] = []
    let start = 0
    for (const match of child.value.matchAll(PR_REF)) {
      const [value, repo, digits] = match
      if (match.index > start) parts.push({ type: "text", value: child.value.slice(start, match.index) })
      parts.push({ type: "element", tagName: "span", properties: { dataPrRef: `${repo ?? ""}#${digits}` }, children: [{ type: "text", value }] })
      start = match.index + value.length
    }
    if (!start) return [child]
    if (start < child.value.length) parts.push({ type: "text", value: child.value.slice(start) })
    return parts
  })
  parent.children = children as typeof parent.children
}

export function rehypePrRefs() {
  return markPrRefs
}
