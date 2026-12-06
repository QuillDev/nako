import { api } from "./api"

export type DocRemote = {
  kind: "gdrive" | "erp_context"
  label: string
  url: string
}

export type DocSummary = {
  doc_id: string
  name: string
  doc_type: string
  folder_path: string
  modified_time: string
  last_synced_at: string
  remotes: DocRemote[]
}

export type DocsListResponse = {
  initialized: boolean
  docs: DocSummary[]
  synced_at: string | null
  healthy: boolean
  sync_error: string
}

export type DocSheetTab = {
  title: string
  gid: string
}

export type DocSlide = {
  index: number
  title: string
  asset: string
  notes: string
}

export type DocContentResponse =
  | { kind: "markdown"; doc: DocSummary; markdown: string }
  | {
      kind: "slides"
      doc: DocSummary
      revision_key: string
      pdf_available: boolean
      slides: DocSlide[]
      markdown: string
    }
  | {
      kind: "sheet"
      doc: DocSummary
      tabs: DocSheetTab[]
      active_tab: string
      rows: string[][]
      formulas: Record<string, string>
      truncated: boolean
    }
  | { kind: "text"; doc: DocSummary; text: string }
  | { kind: "unsupported"; doc: DocSummary }

export type DocSearchHit = {
  doc_id: string
  name: string
  doc_type: string
  folder_path: string
  location: string
  heading: string
  tab: string
  row_start: number | null
  row_end: number | null
  snippet: string
}

export type DocsSearchResponse = {
  query: string
  results: DocSearchHit[]
}

export type DocHeading = {
  id: string
  text: string
}

export type FolderGroup = {
  folder: string
  items: Array<{ doc: DocSummary; sub: string }>
}

export function fetchDocsList(): Promise<DocsListResponse> {
  return api<DocsListResponse>("/api/docs")
}

export function fetchDocContent(docId: string, tab?: string | null): Promise<DocContentResponse> {
  const params = new URLSearchParams({ id: docId })
  if (tab) params.set("tab", tab)
  return api<DocContentResponse>(`/api/docs/item?${params.toString()}`)
}

export function searchDocs(query: string, limit = 30): Promise<DocsSearchResponse> {
  const params = new URLSearchParams({ q: query, limit: String(limit) })
  return api<DocsSearchResponse>(`/api/docs/search?${params.toString()}`)
}

export function docsHash(docId?: string | null, tab?: string | null): string {
  if (!docId) return "#/docs"
  const base = `#/docs/${encodeURIComponent(docId)}`
  return tab ? `${base}?tab=${encodeURIComponent(tab)}` : base
}

export function docAssetUrl(
  docId: string,
  name: string,
  opts?: { revisionKey?: string; download?: boolean },
): string {
  const params = new URLSearchParams({ id: docId, name })
  if (opts?.revisionKey) params.set("v", opts.revisionKey)
  if (opts?.download) params.set("download", "1")
  return `/api/docs/asset?${params.toString()}`
}

export function slideHeadingText(slide: DocSlide): string {
  return slide.title ? `Slide ${slide.index}: ${slide.title}` : `Slide ${slide.index}`
}

const TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const DATE_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })

/** Format an ISO timestamp compactly: time only if today, else short month and day. */
export function formatDocTime(iso: string | null | undefined): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  return sameDay ? TIME_FMT.format(date) : DATE_FMT.format(date)
}

/** Group docs into a unified local folder tree, collapsing a shared single top-level root. */
export function groupDocsByFolder(docs: DocSummary[]): FolderGroup[] {
  const roots = new Set<string>()
  for (const doc of docs) {
    const first = doc.folder_path.split("/").find(Boolean)
    if (first) roots.add(first)
  }
  const stripSharedRoot = roots.size === 1

  const map = new Map<string, Array<{ doc: DocSummary; sub: string }>>()
  for (const doc of docs) {
    const parts = doc.folder_path.split("/").filter(Boolean)
    let folder = "Unfiled"
    let sub = ""
    if (parts.length === 1) {
      folder = parts[0]!
    } else if (parts.length >= 2) {
      if (stripSharedRoot) {
        folder = parts[1]!
        sub = parts.slice(2).join(" / ")
      } else {
        folder = `${parts[0]!} / ${parts[1]!}`
        sub = parts.slice(2).join(" / ")
      }
    }
    const bucket = map.get(folder)
    if (bucket) bucket.push({ doc, sub })
    else map.set(folder, [{ doc, sub }])
  }

  return [...map.entries()].map(([folder, items]) => ({ folder, items }))
}

function unescapeHeading(raw: string): string {
  return raw
    .replace(/\*\*/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!$])/g, "$1")
    .trim()
}

export function headingSlug(text: string): string {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `doc-h-${base || "section"}`
}

function stripHeadingNumber(text: string): string {
  return text.replace(/^\d+\.\s+/, "").trim().toLowerCase()
}

/** Clean Google Drive markdown export quirks and extract H2 headings for the rail outline. */
export function prepareDocMarkdown(raw: string, title: string): { markdown: string; headings: DocHeading[] } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n")
  // Drop a leading H1 that just repeats the document title shown in the reader header.
  if (lines[0]?.startsWith("# ")) {
    const h1 = unescapeHeading(lines[0].slice(2))
    if (h1.toLowerCase() === title.trim().toLowerCase()) {
      lines.shift()
      while (lines.length > 0 && lines[0]?.trim() === "") lines.shift()
    }
  }

  const headings: DocHeading[] = []
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    const unquoted = line.startsWith("> ") ? line.slice(2) : line === ">" ? "" : line
    const h2 = /^##\s+(.+)$/.exec(unquoted)
    if (h2) {
      const text = unescapeHeading(h2[1]!)
      const id = headingSlug(text)
      if (!seen.has(id)) {
        seen.add(id)
        headings.push({ id, text })
      }
      cleaned.push(`## ${text}`)
      continue
    }
    cleaned.push(unquoted)
  }

  return { markdown: cleaned.join("\n"), headings }
}

/** Find the heading ID matching a search hit's heading label. */
export function matchHeadingId(headings: DocHeading[], targetHeading: string): string | null {
  if (!targetHeading) return null
  const needle = targetHeading.trim().toLowerCase()
  const needleNoNum = stripHeadingNumber(targetHeading)
  const found = headings.find((h) => h.text.toLowerCase() === needle || stripHeadingNumber(h.text) === needleNoNum)
  return found?.id ?? null
}

/** Split an FTS snippet containing `<<...>>` markers into plain/highlighted segments. */
export function splitSnippet(snippet: string): Array<{ text: string; hit: boolean; key: string }> {
  const parts: Array<{ text: string; hit: boolean; key: string }> = []
  const re = /<<(.*?)>>/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(snippet)) !== null) {
    if (match.index > last) {
      parts.push({ text: snippet.slice(last, match.index), hit: false, key: `p-${last}` })
    }
    parts.push({ text: match[1]!, hit: true, key: `h-${match.index}` })
    last = match.index + match[0].length
  }
  if (last < snippet.length) {
    parts.push({ text: snippet.slice(last), hit: false, key: `p-${last}` })
  }
  return parts
}

/** Convert zero-based column index to spreadsheet column letters (A, B, ..., Z, AA, ...). */
export function sheetColName(index: number): string {
  let n = index + 1
  let out = ""
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

const NUMERIC_CELL = /^\(?-?\$?[\d,]*\.?\d+%?\)?$/

export function isNumericCell(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === "-" || NUMERIC_CELL.test(trimmed)
}

export function parseHyperlinkFormula(formula: string): { url: string; label: string } | null {
  const match = /^=HYPERLINK\("([^"]+)","([^"]*)"\)/i.exec(formula.trim())
  if (!match) return null
  const url = match[1]!
  if (!/^https?:\/\//i.test(url)) return null
  return { url, label: match[2]! || url }
}

export function buildMatchRegex(query: string): RegExp | null {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^"+|"+$/g, "").trim())
    .filter((w) => w.length >= 2 && w !== "AND" && w !== "OR" && w !== "NOT")
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  if (tokens.length === 0) return null
  return new RegExp(`(${tokens.join("|")})`, "gi")
}

export function findMatchingSheetRow(rows: string[][], query: string, rowStart: number | null, rowEnd: number | null): number | null {
  const re = buildMatchRegex(query)
  const minIdx = rowStart ? Math.max(1, rowStart - 1) : 1
  const maxIdx = rowEnd ? Math.min(rows.length - 1, rowEnd) : rows.length - 1
  if (re) {
    for (let i = minIdx; i <= maxIdx; i++) {
      const joined = (rows[i] ?? []).join(" ")
      re.lastIndex = 0
      if (re.test(joined)) return i
    }
    for (let i = 1; i < rows.length; i++) {
      const joined = (rows[i] ?? []).join(" ")
      re.lastIndex = 0
      if (re.test(joined)) return i
    }
  }
  return rowStart && rowStart > 1 && rowStart <= rows.length ? rowStart - 1 : null
}
