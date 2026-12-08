import { DownloadIcon, ExternalLinkIcon } from "lucide-react"
import { type ComponentProps, Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import {
  buildMatchRegex,
  docAssetUrl,
  type DocContentResponse,
  type DocHeading,
  type DocSummary,
  findMatchingSheetRow,
  formatDocTime,
  headingSlug,
  isNumericCell,
  parseHyperlinkFormula,
  prepareDocMarkdown,
  sheetColName,
  slideHeadingText,
} from "@/lib/docs"
import { useMarkdown } from "@/lib/markdown"
import { cn } from "@/lib/utils"

type HighlightRegistry = {
  set: (name: string, highlight: unknown) => void
  delete: (name: string) => void
}

type CssWithHighlights = {
  highlights?: HighlightRegistry
}

type HighlightCtor = new (...ranges: Range[]) => unknown

function applyCssHighlights(container: HTMLElement | null, query: string) {
  const registry = (globalThis.CSS as CssWithHighlights | undefined)?.highlights
  const HighlightClass = (globalThis as { Highlight?: HighlightCtor }).Highlight
  if (!registry || !HighlightClass) return
  if (!container || !query.trim()) {
    registry.delete("doc-match")
    return
  }
  const re = buildMatchRegex(query)
  if (!re) {
    registry.delete("doc-match")
    return
  }
  const ranges: Range[] = []
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node && ranges.length < 400) {
    const text = node.nodeValue ?? ""
    re.lastIndex = 0
    let match = re.exec(text)
    while (match && ranges.length < 400) {
      const range = document.createRange()
      range.setStart(node, match.index)
      range.setEnd(node, match.index + match[0].length)
      ranges.push(range)
      match = re.exec(text)
    }
    node = walker.nextNode()
  }
  if (ranges.length > 0) registry.set("doc-match", new HighlightClass(...ranges))
  else registry.delete("doc-match")
}

function clearCssHighlights() {
  const registry = (globalThis.CSS as CssWithHighlights | undefined)?.highlights
  registry?.delete("doc-match")
}

function DocFacts({ doc, extra }: { doc: DocSummary; extra?: Array<{ key: string; node: ReactNode }> }) {
  const edited = formatDocTime(doc.modified_time)
  const folder = doc.folder_path ? doc.folder_path.replaceAll("/", " / ") : ""
  const items: Array<{ key: string; node: ReactNode }> = []
  if (folder) items.push({ key: "folder", node: <span>{folder}</span> })
  if (edited) items.push({ key: "edited", node: <span>edited {edited}</span> })
  for (const remote of doc.remotes) {
    if (remote.url) {
      items.push({
        key: `remote-${remote.kind}`,
        node: (
          <a
            className="inline-flex items-center gap-1 hover:text-foreground hover:underline underline-offset-2"
            href={remote.url}
            rel="noreferrer"
            target="_blank"
          >
            Open in {remote.label}
            <ExternalLinkIcon className="size-3" />
          </a>
        ),
      })
    } else {
      items.push({
        key: `remote-${remote.kind}`,
        node: <span>Synced to {remote.label}</span>,
      })
    }
  }
  if (extra) items.push(...extra)
  if (items.length === 0) return null
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs">
      {items.map((item, idx) => (
        <Fragment key={item.key}>
          {idx > 0 && <span aria-hidden="true" className="opacity-50">·</span>}
          {item.node}
        </Fragment>
      ))}
    </p>
  )
}

function textOfNode(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join("")
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: ReactNode } }).props
    return props?.children ? textOfNode(props.children) : ""
  }
  return ""
}

function DocH2({ children, className, ...props }: ComponentProps<"h2">) {
  const id = headingSlug(textOfNode(children).trim())
  return (
    <h2 className={cn("mt-8 mb-3 scroll-mt-6 font-semibold text-base text-foreground", className)} id={id} {...props}>
      {children}
    </h2>
  )
}

const DOC_MARKDOWN_COMPONENTS = { h2: DocH2 }

function MarkdownBody({
  markdownText,
  anchor,
  highlightQuery,
}: {
  markdownText: string
  anchor: { id: string; seq: number } | null
  highlightQuery: string
}) {
  const markdown = useMarkdown()
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!anchor || !bodyRef.current) return
    const target = bodyRef.current.querySelector(`#${CSS.escape(anchor.id)}`)
    if (target) target.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [anchor])

  useEffect(() => {
    applyCssHighlights(bodyRef.current, highlightQuery)
    return clearCssHighlights
  }, [highlightQuery])

  return (
    <div
      className="text-sm leading-relaxed text-foreground [&>*:first-child]:mt-0 [&_p]:my-3 [&_ul]:my-3 [&_ol]:my-3 [&_li]:my-1.5 [&_a]:underline [&_a]:underline-offset-2 [&_a]:text-foreground/90 hover:[&_a]:text-foreground"
      ref={bodyRef}
    >
      {markdown ? (
        <markdown.Streamdown components={DOC_MARKDOWN_COMPONENTS} mode="static" plugins={markdown.plugins}>
          {markdownText}
        </markdown.Streamdown>
      ) : (
        <div className="whitespace-pre-wrap text-muted-foreground">{markdownText}</div>
      )}
    </div>
  )
}

function MarkdownDocView({
  doc,
  rawMarkdown,
  anchor,
  highlightQuery,
  onHeadings,
}: {
  doc: DocSummary
  rawMarkdown: string
  anchor: { id: string; seq: number } | null
  highlightQuery: string
  onHeadings: (headings: DocHeading[]) => void
}) {
  const markdown = useMarkdown()
  const prepared = useMemo(() => prepareDocMarkdown(rawMarkdown, doc.name), [rawMarkdown, doc.name])

  useEffect(() => {
    onHeadings(prepared.headings)
  }, [prepared.headings, onHeadings])

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 md:px-10 md:py-8">
      <article className="mx-auto w-full max-w-[680px]">
        <header className="mb-6">
          <h1 className="font-semibold text-xl tracking-tight text-foreground">{doc.name}</h1>
          <DocFacts doc={doc} />
        </header>
        <MarkdownBody
          anchor={anchor}
          highlightQuery={highlightQuery}
          key={`${doc.doc_id}:${Boolean(markdown)}`}
          markdownText={prepared.markdown}
        />
      </article>
    </div>
  )
}

function SlidesDocView({
  content,
  anchor,
  highlightQuery,
}: {
  content: Extract<DocContentResponse, { kind: "slides" }>
  anchor: { id: string; seq: number } | null
  highlightQuery: string
}) {
  const [mode, setMode] = useState<"slides" | "text">("slides")
  const deckRef = useRef<HTMLDivElement>(null)
  const markdown = useMarkdown()
  const hasMarkdown = Boolean(content.markdown.trim())
  const prepared = useMemo(
    () => (hasMarkdown ? prepareDocMarkdown(content.markdown, content.doc.name) : null),
    [hasMarkdown, content.markdown, content.doc.name],
  )

  useEffect(() => {
    if (mode !== "slides" || !anchor || !deckRef.current) return
    const target = deckRef.current.querySelector(`#${CSS.escape(anchor.id)}`)
    if (target) target.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [mode, anchor])

  const extraFacts = useMemo(() => {
    if (!content.pdf_available) return undefined
    const pdfHref = docAssetUrl(content.doc.doc_id, "deck.pdf", {
      revisionKey: content.revision_key,
      download: true,
    })
    return [
      {
        key: "download-pdf",
        node: (
          <a
            className="inline-flex items-center gap-1 hover:text-foreground hover:underline underline-offset-2"
            href={pdfHref}
          >
            PDF
            <DownloadIcon className="size-3" />
          </a>
        ),
      },
    ]
  }, [content.pdf_available, content.doc.doc_id, content.revision_key])

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 md:px-10 md:py-8">
      <div className={cn("mx-auto w-full", mode === "slides" ? "max-w-[920px]" : "max-w-[680px]")}>
        <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="font-semibold text-xl tracking-tight text-foreground">{content.doc.name}</h1>
            <DocFacts doc={content.doc} extra={extraFacts} />
          </div>
          {hasMarkdown && (
            <div className="inline-flex shrink-0 items-center rounded-md border border-border/60 bg-muted/50 p-0.5 text-xs">
              <button
                className={cn(
                  "rounded-[5px] px-2.5 py-1 font-medium transition-colors",
                  mode === "slides" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setMode("slides")}
                type="button"
              >
                Slides
              </button>
              <button
                className={cn(
                  "rounded-[5px] px-2.5 py-1 font-medium transition-colors",
                  mode === "text" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setMode("text")}
                type="button"
              >
                Text
              </button>
            </div>
          )}
        </header>

        {mode === "text" && prepared ? (
          <MarkdownBody
            anchor={anchor}
            highlightQuery={highlightQuery}
            key={`${content.doc.doc_id}:text:${Boolean(markdown)}`}
            markdownText={prepared.markdown}
          />
        ) : (
          <div className="flex flex-col gap-7" ref={deckRef}>
            {content.slides.map((slide, idx) => {
              const heading = slideHeadingText(slide)
              const id = headingSlug(heading)
              const imgSrc = docAssetUrl(content.doc.doc_id, slide.asset, {
                revisionKey: content.revision_key,
              })
              return (
                <section className="scroll-mt-6" id={id} key={slide.asset}>
                  <div className="mb-1.5 flex items-baseline gap-2 text-xs text-muted-foreground">
                    <span className="shrink-0 tabular-nums">{slide.index}</span>
                    {slide.title && <span className="min-w-0 truncate">{slide.title}</span>}
                  </div>
                  <div className="overflow-hidden rounded-lg border border-border/60 bg-white">
                    <img
                      alt={heading}
                      className="block h-auto w-full"
                      decoding="async"
                      loading={idx < 2 ? "eager" : "lazy"}
                      src={imgSrc}
                    />
                  </div>
                  {slide.notes && (
                    <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                      {slide.notes}
                    </p>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function SheetGrid({
  content,
  highlightQuery,
  highlightedRow,
  selectedCell,
  onToggleCell,
}: {
  content: Extract<DocContentResponse, { kind: "sheet" }>
  highlightQuery: string
  highlightedRow: number | null
  selectedCell: string
  onToggleCell: (ref: string) => void
}) {
  const gridRef = useRef<HTMLDivElement>(null)
  const head = useMemo(() => {
    const colCount = content.rows.reduce((max, row) => Math.max(max, row.length), 0)
    const first = content.rows[0] ?? []
    return Array.from({ length: colCount }, (_, i) => first[i] ?? "")
  }, [content.rows])
  const body = useMemo(() => content.rows.slice(1), [content.rows])

  const numericCols = useMemo(
    () =>
      head.map((_, colIdx) => {
        if (colIdx === 0) return false
        let hasFilled = false
        for (const row of body) {
          const val = (row[colIdx] ?? "").trim()
          if (!val) continue
          hasFilled = true
          if (!isNumericCell(val)) return false
        }
        return hasFilled
      }),
    [head, body],
  )

  useEffect(() => {
    if (highlightedRow === null || !gridRef.current) return
    const tr = gridRef.current.querySelector(`tr[data-row="${highlightedRow}"]`)
    if (tr) tr.scrollIntoView({ behavior: "smooth", block: "center" })
  }, [highlightedRow])

  useEffect(() => {
    applyCssHighlights(gridRef.current, highlightQuery)
    return clearCssHighlights
  }, [highlightQuery])

  if (head.length === 0) {
    return <p className="px-5 py-6 text-muted-foreground text-sm md:px-7">This sheet tab is empty.</p>
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto" ref={gridRef}>
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr>
            {head.map((label, colIdx) => (
              <th
                className={cn(
                  "sticky top-0 z-10 whitespace-nowrap border-b bg-background px-3 py-2 font-medium text-muted-foreground",
                  colIdx === 0 ? "left-0 z-20 text-left" : numericCols[colIdx] ? "text-right" : "text-left",
                )}
                key={`${sheetColName(colIdx)}-${label}`}
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowOffset) => {
            const rowNum = rowOffset + 1
            const isEmpty = row.every((cell) => !cell.trim())
            const isTotal = (row[0] ?? "").trim().toLowerCase() === "total"
            const isMatched = highlightedRow === rowNum
            if (isEmpty) {
              return (
                <tr data-row={rowNum} key={`r-${rowNum}`}>
                  <td className="h-4 border-b border-border/40" colSpan={Math.max(1, head.length)}>
                    {"\u00A0"}
                  </td>
                </tr>
              )
            }
            return (
              <tr
                className={cn(
                  "border-b border-border/50 hover:bg-accent/40",
                  isTotal && "font-medium",
                  isMatched && "bg-primary/10",
                )}
                data-row={rowNum}
                key={`r-${rowNum}`}
              >
                {head.map((_, colIdx) => {
                  const value = row[colIdx] ?? ""
                  const ref = `${sheetColName(colIdx)}${rowNum + 1}`
                  const formula = content.formulas[ref] ?? ""
                  const hyperlink = formula ? parseHyperlinkFormula(formula) : null
                  const isNum = numericCols[colIdx]
                  const isDash = value.trim() === "-"
                  const isSel = selectedCell === ref
                  return (
                    <td
                      className={cn(
                        "whitespace-nowrap px-3 py-1.5 align-top",
                        colIdx === 0 && "sticky left-0 z-10 bg-background font-normal text-foreground",
                        isMatched && colIdx === 0 && "bg-[color-mix(in_srgb,var(--primary)_10%,var(--background))]",
                        isNum && "text-right tabular-nums",
                        isDash && "text-muted-foreground/60",
                        !isNum && value.length > 48 && "max-w-sm whitespace-normal",
                        isSel && "bg-accent text-foreground ring-1 ring-inset ring-foreground/25",
                      )}
                      key={ref}
                    >
                      {hyperlink ? (
                        <a
                          className="underline underline-offset-2 hover:text-foreground"
                          href={hyperlink.url}
                          rel="noreferrer"
                          target="_blank"
                        >
                          {hyperlink.label}
                        </a>
                      ) : (
                        <button
                          aria-label={value ? `${ref}: ${value}` : `Cell ${ref}`}
                          className={cn("block min-h-[1rem] w-full", isNum ? "text-right" : "text-left")}
                          onClick={() => onToggleCell(ref)}
                          type="button"
                        >
                          {value}
                        </button>
                      )}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
      {content.truncated && (
        <p className="px-4 py-3 text-muted-foreground text-xs">Showing the first {content.rows.length} rows.</p>
      )}
    </div>
  )
}

function SheetDocView({
  content,
  highlightQuery,
  rowStart,
  rowEnd,
  onSelectTab,
}: {
  content: Extract<DocContentResponse, { kind: "sheet" }>
  highlightQuery: string
  rowStart: number | null
  rowEnd: number | null
  onSelectTab: (tab: string) => void
}) {
  const [selectedCell, setSelectedCell] = useState<string>("")
  const highlightedRow = useMemo(
    () => (highlightQuery || rowStart ? findMatchingSheetRow(content.rows, highlightQuery, rowStart, rowEnd) : null),
    [content.rows, highlightQuery, rowStart, rowEnd],
  )

  const selectedValue = useMemo(() => {
    if (!selectedCell) return ""
    if (content.formulas[selectedCell]) return content.formulas[selectedCell]!
    const match = /^([A-Z]+)(\d+)$/.exec(selectedCell)
    if (!match) return ""
    let col = 0
    for (const ch of match[1]!) col = col * 26 + (ch.charCodeAt(0) - 64)
    const row = Number(match[2]) - 1
    return content.rows[row]?.[col - 1] ?? ""
  }, [selectedCell, content.formulas, content.rows])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-5 pt-5 pb-3 md:px-7">
        <h1 className="font-semibold text-lg tracking-tight text-foreground">{content.doc.name}</h1>
        <DocFacts doc={content.doc} />
      </div>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-5 md:px-7">
        {content.tabs.map((tab) => (
          <button
            className={cn(
              "shrink-0 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
              tab.title === content.active_tab
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            key={tab.title}
            onClick={() => {
              setSelectedCell("")
              onSelectTab(tab.title)
            }}
            type="button"
          >
            {tab.title}
          </button>
        ))}
        {selectedCell && (
          <div className="ml-auto flex min-w-0 max-w-md items-center gap-2 pl-4 text-xs text-muted-foreground">
            <span className="shrink-0 font-mono font-medium text-foreground">{selectedCell}</span>
            <span className="truncate font-mono">{selectedValue}</span>
          </div>
        )}
      </div>
      <SheetGrid
        content={content}
        highlightedRow={highlightedRow}
        highlightQuery={highlightQuery}
        key={`${content.doc.doc_id}:${content.active_tab}`}
        onToggleCell={(ref) => setSelectedCell((prev) => (prev === ref ? "" : ref))}
        selectedCell={selectedCell}
      />
    </div>
  )
}

export function DocReader({
  content,
  loading,
  error,
  anchor,
  highlightQuery,
  rowStart,
  rowEnd,
  onHeadings,
  onSelectTab,
}: {
  content: DocContentResponse | null
  loading: boolean
  error: string
  anchor: { id: string; seq: number } | null
  highlightQuery: string
  rowStart: number | null
  rowEnd: number | null
  onHeadings: (headings: DocHeading[]) => void
  onSelectTab: (tab: string) => void
}) {
  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-muted-foreground text-sm" role="alert">
        {error}
      </div>
    )
  }
  if (loading && !content) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-muted-foreground text-sm">
        Loading document…
      </div>
    )
  }
  if (!content) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-muted-foreground text-sm">
        Pick a document to read.
      </div>
    )
  }
  if (content.kind === "markdown") {
    return (
      <MarkdownDocView
        anchor={anchor}
        doc={content.doc}
        highlightQuery={highlightQuery}
        onHeadings={onHeadings}
        rawMarkdown={content.markdown}
      />
    )
  }
  if (content.kind === "slides") {
    return (
      <SlidesDocView
        anchor={anchor}
        content={content}
        highlightQuery={highlightQuery}
        key={content.doc.doc_id}
      />
    )
  }
  if (content.kind === "sheet") {
    return (
      <SheetDocView
        content={content}
        highlightQuery={highlightQuery}
        key={`${content.doc.doc_id}:${content.active_tab}`}
        onSelectTab={onSelectTab}
        rowEnd={rowEnd}
        rowStart={rowStart}
      />
    )
  }
  if (content.kind === "text") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 md:px-10 md:py-8">
        <article className="mx-auto w-full max-w-[680px]">
          <header className="mb-6">
            <h1 className="font-semibold text-xl tracking-tight text-foreground">{content.doc.name}</h1>
            <DocFacts doc={content.doc} />
          </header>
          <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-foreground">{content.text}</pre>
        </article>
      </div>
    )
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 md:px-10 md:py-8">
      <article className="mx-auto w-full max-w-[680px]">
        <header className="mb-4">
          <h1 className="font-semibold text-xl tracking-tight text-foreground">{content.doc.name}</h1>
          <DocFacts doc={content.doc} />
        </header>
        <p className="text-muted-foreground text-sm">This file type cannot be previewed here yet.</p>
      </article>
    </div>
  )
}
