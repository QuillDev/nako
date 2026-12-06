import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  PanelLeftIcon,
  PresentationIcon,
  SearchIcon,
  Table2Icon,
  XIcon,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { navigate } from "@/hooks/use-portal"
import {
  type DocContentResponse,
  type DocHeading,
  type DocSearchHit,
  type DocsListResponse,
  docsHash,
  fetchDocContent,
  fetchDocsList,
  type FolderGroup,
  formatDocTime,
  groupDocsByFolder,
  matchHeadingId,
  searchDocs,
  slideHeadingText,
  splitSnippet,
  headingSlug,
} from "@/lib/docs"
import { cn } from "@/lib/utils"
import { DocReader } from "./docs-reader"
import { PageHeader } from "./header"

type JumpTarget = {
  docId: string
  heading: string
  tab: string
  rowStart: number | null
  rowEnd: number | null
  query: string
}

function DocIcon({ type }: { type: string }) {
  if (type === "sheet" || type === "csv") {
    return <Table2Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  }
  if (type === "slides") {
    return <PresentationIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  }
  return <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
}

function SyncChip({ list }: { list: DocsListResponse | null }) {
  if (!list?.initialized) return null
  const syncedLabel = formatDocTime(list.synced_at)
  const failing = !list.healthy
  if (!failing && !syncedLabel) return null
  return (
    <span
      className="inline-flex h-7 items-center gap-1.5 px-2 text-xs text-muted-foreground tabular-nums"
      title={failing ? list.sync_error || "Document sync failing" : "Local docs sync automatically"}
    >
      <span className={cn("size-1.5 rounded-full", failing ? "bg-destructive" : "bg-emerald-500")} />
      <span>{failing ? "sync failing" : `synced ${syncedLabel}`}</span>
    </span>
  )
}

function SearchResultsList({
  hits,
  searching,
  activeHitKey,
  onOpenDoc,
  onOpenHit,
}: {
  hits: DocSearchHit[]
  searching: boolean
  activeHitKey: string
  onOpenDoc: (docId: string) => void
  onOpenHit: (hit: DocSearchHit, key: string) => void
}) {
  const grouped = useMemo(() => {
    const map = new Map<string, { docId: string; name: string; docType: string; hits: Array<{ hit: DocSearchHit; key: string }> }>()
    const seenKeys = new Map<string, number>()
    for (const hit of hits) {
      const base = `${hit.doc_id}:${hit.location}:${hit.row_start ?? ""}:${hit.row_end ?? ""}:${hit.snippet.slice(0, 32)}`
      const count = (seenKeys.get(base) ?? 0) + 1
      seenKeys.set(base, count)
      const key = count === 1 ? base : `${base}#${count}`
      const existing = map.get(hit.doc_id)
      if (existing) existing.hits.push({ hit, key })
      else map.set(hit.doc_id, { docId: hit.doc_id, name: hit.name, docType: hit.doc_type, hits: [{ hit, key }] })
    }
    return [...map.values()]
  }, [hits])

  if (searching && grouped.length === 0) {
    return <p className="px-2 py-4 text-muted-foreground text-xs">Searching…</p>
  }
  if (grouped.length === 0) {
    return <p className="px-2 py-4 text-muted-foreground text-xs">No matching docs.</p>
  }

  return (
    <div className="flex flex-col gap-2">
      {grouped.map((group) => (
        <div key={group.docId}>
          <button
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-medium text-xs text-foreground hover:bg-accent"
            onClick={() => onOpenDoc(group.docId)}
            title={group.name}
            type="button"
          >
            <DocIcon type={group.docType} />
            <span className="min-w-0 flex-1 truncate">{group.name}</span>
          </button>
          <div className="mt-0.5 flex flex-col gap-0.5 pl-4">
            {group.hits
              .filter(({ hit }) => hit.snippet || hit.location)
              .map(({ hit, key }) => {
                const segments = splitSnippet(hit.snippet)
                return (
                  <button
                    className={cn(
                      "flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-accent",
                      activeHitKey === key && "bg-accent",
                    )}
                    key={key}
                    onClick={() => onOpenHit(hit, key)}
                    type="button"
                  >
                    {hit.location && <span className="truncate text-[11px] text-muted-foreground">{hit.location}</span>}
                    {hit.snippet && (
                      <span className="line-clamp-2 text-xs leading-snug text-foreground/85">
                        {segments.map((seg) =>
                          seg.hit ? (
                            <mark className="rounded-[3px] bg-primary/20 px-0.5 text-foreground" key={seg.key}>
                              {seg.text}
                            </mark>
                          ) : (
                            <span key={seg.key}>{seg.text}</span>
                          ),
                        )}
                      </span>
                    )}
                  </button>
                )
              })}
          </div>
        </div>
      ))}
    </div>
  )
}

function FolderTree({
  groups,
  closed,
  docId,
  activeDocId,
  headings,
  activeAnchor,
  onToggleFolder,
  onOpenDoc,
  onSelectHeading,
}: {
  groups: FolderGroup[]
  closed: Set<string>
  docId: string | null
  activeDocId: string | null
  headings: DocHeading[]
  activeAnchor: string | null
  onToggleFolder: (folder: string) => void
  onOpenDoc: (docId: string) => void
  onSelectHeading: (id: string) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      {groups.map((group) => {
        const isClosed = closed.has(group.folder)
        return (
          <div key={group.folder}>
            <button
              className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onToggleFolder(group.folder)}
              type="button"
            >
              {isClosed ? (
                <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
              ) : (
                <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">{group.folder}</span>
            </button>
            {!isClosed && (
              <div className="flex flex-col gap-0.5">
                {group.items.map(({ doc, sub }) => {
                  const selected = doc.doc_id === activeDocId
                  return (
                    <div key={doc.doc_id}>
                      <button
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
                          selected
                            ? docId
                              ? "bg-accent text-foreground"
                              : "text-foreground/90 md:bg-accent md:text-foreground"
                            : "text-foreground/90",
                        )}
                        onClick={() => onOpenDoc(doc.doc_id)}
                        title={doc.name}
                        type="button"
                      >
                        <DocIcon type={doc.doc_type} />
                        <span className="min-w-0 flex-1 truncate">{doc.name}</span>
                        {sub && <span className="shrink-0 text-[11px] text-muted-foreground">{sub}</span>}
                      </button>
                      {selected && headings.length > 0 && (
                        <div className={cn("my-1 ml-5 flex flex-col gap-0.5 border-l pl-2.5", !docId && "hidden md:flex")}>
                          {headings.map((h) => (
                            <button
                              className={cn(
                                "truncate rounded px-1.5 py-1 text-left text-xs transition-colors hover:text-foreground",
                                activeAnchor === h.id ? "text-foreground" : "text-muted-foreground",
                              )}
                              key={h.id}
                              onClick={() => onSelectHeading(h.id)}
                              title={h.text}
                              type="button"
                            >
                              {h.text}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function DocsRailBody({
  list,
  listError,
  query,
  hits,
  searching,
  activeHitKey,
  groups,
  closedFolders,
  docId,
  activeDocId,
  headings,
  resolvedAnchor,
  onToggleFolder,
  onOpenDoc,
  onOpenHit,
  onSelectHeading,
}: {
  list: DocsListResponse | null
  listError: string
  query: string
  hits: DocSearchHit[]
  searching: boolean
  activeHitKey: string
  groups: FolderGroup[]
  closedFolders: Set<string>
  docId: string | null
  activeDocId: string | null
  headings: DocHeading[]
  resolvedAnchor: string | null
  onToggleFolder: (folder: string) => void
  onOpenDoc: (docId: string) => void
  onOpenHit: (hit: DocSearchHit, key: string) => void
  onSelectHeading: (id: string) => void
}) {
  if (listError) {
    return (
      <p className="px-2 py-3 text-destructive text-xs" role="alert">
        {listError}
      </p>
    )
  }
  if (!list) return <p className="px-2 py-3 text-muted-foreground text-xs">Loading docs…</p>
  if (!list.initialized) {
    return <p className="px-2 py-3 text-muted-foreground text-xs">No local doc store initialized yet.</p>
  }
  if (list.docs.length === 0) {
    return <p className="px-2 py-3 text-muted-foreground text-xs">No synced docs yet.</p>
  }
  if (query.trim()) {
    return (
      <SearchResultsList
        activeHitKey={activeHitKey}
        hits={hits}
        onOpenDoc={onOpenDoc}
        onOpenHit={onOpenHit}
        searching={searching}
      />
    )
  }
  return (
    <FolderTree
      activeAnchor={resolvedAnchor}
      activeDocId={activeDocId}
      closed={closedFolders}
      docId={docId}
      groups={groups}
      headings={headings}
      onOpenDoc={onOpenDoc}
      onSelectHeading={onSelectHeading}
      onToggleFolder={onToggleFolder}
    />
  )
}

function useDocsList() {
  const [list, setList] = useState<DocsListResponse | null>(null)
  const [error, setError] = useState("")

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await fetchDocsList()
        if (!cancelled) {
          setList(res)
          setError("")
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load docs")
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return { list, error }
}

function useDocContent(activeDocId: string | null, tab: string | null) {
  const requestKey = activeDocId ? `${activeDocId}::${tab ?? ""}` : ""
  const [state, setState] = useState<{ key: string; content: DocContentResponse | null; error: string }>({
    key: "",
    content: null,
    error: "",
  })

  useEffect(() => {
    if (!activeDocId) return
    let cancelled = false
    void (async () => {
      try {
        const res = await fetchDocContent(activeDocId, tab)
        if (!cancelled) setState({ key: requestKey, content: res, error: "" })
      } catch (err) {
        if (!cancelled) {
          setState({
            key: requestKey,
            content: null,
            error: err instanceof Error ? err.message : "Could not load document",
          })
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeDocId, tab, requestKey])

  if (!activeDocId) return { content: null, loading: false, error: "" }
  return {
    content: state.content,
    loading: state.key !== requestKey,
    error: state.key === requestKey ? state.error : "",
  }
}

function useDocSearch(query: string) {
  const trimmed = query.trim()
  const [state, setState] = useState<{ query: string; hits: DocSearchHit[] }>({ query: "", hits: [] })

  useEffect(() => {
    if (!trimmed) return
    let cancelled = false
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await searchDocs(trimmed, 30)
          if (!cancelled) setState({ query: trimmed, hits: res.results })
        } catch {
          if (!cancelled) setState({ query: trimmed, hits: [] })
        }
      })()
    }, 160)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [trimmed])

  if (!trimmed) return { hits: [], searching: false }
  return { hits: state.query === trimmed ? state.hits : [], searching: state.query !== trimmed }
}

function readInitialCollapsed(): boolean {
  try {
    return localStorage.getItem("docs:rail:collapsed") === "1"
  } catch {
    return false
  }
}

function saveCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem("docs:rail:collapsed", collapsed ? "1" : "0")
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

function DocsSearchInput({
  query,
  onChange,
  onClear,
}: {
  query: string
  onChange: (value: string) => void
  onClear: () => void
}) {
  return (
    <div className="shrink-0 px-3 pt-1 pb-2">
      <div className="relative flex items-center">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
        <input
          aria-label="Search docs"
          className="h-8 w-full rounded-md border border-input bg-transparent pr-7 pl-8 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-foreground/30"
          onChange={(e) => onChange(e.target.value)}
          placeholder="Search docs"
          spellCheck={false}
          type="search"
          value={query}
        />
        {query && (
          <button
            aria-label="Clear search"
            className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            onClick={onClear}
            type="button"
          >
            <XIcon className="size-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}

function DocsHeader({
  docId,
  activeTitle,
  list,
  railCollapsed,
  onToggleRail,
}: {
  docId: string | null
  activeTitle: string | null
  list: DocsListResponse | null
  railCollapsed: boolean
  onToggleRail: () => void
}) {
  const railLabel = railCollapsed ? "Show docs list" : "Hide docs list"
  const title = docId && activeTitle ? (
    <>
      <span className="md:hidden">{activeTitle}</span>
      <span className="hidden md:inline">Docs</span>
    </>
  ) : (
    "Docs"
  )
  return (
    <PageHeader back={docId ? () => navigate("#/docs") : undefined} title={title}>
      <div className="flex items-center gap-1">
        <SyncChip list={list} />
        <Button
          aria-label={railLabel}
          className="hidden text-muted-foreground md:inline-flex"
          onClick={onToggleRail}
          size="icon"
          title={railLabel}
          variant="ghost"
        >
          <PanelLeftIcon className="size-4" />
        </Button>
      </div>
    </PageHeader>
  )
}

function useRailState() {
  const [closedFolders, setClosedFolders] = useState<Set<string>>(() => new Set())
  const [railCollapsed, setRailCollapsed] = useState<boolean>(readInitialCollapsed)

  useEffect(() => {
    saveCollapsed(railCollapsed)
  }, [railCollapsed])

  const toggleRail = useCallback(() => {
    setRailCollapsed((prev) => !prev)
  }, [])

  const toggleFolder = useCallback((folder: string) => {
    setClosedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folder)) next.delete(folder)
      else next.add(folder)
      return next
    })
  }, [])

  return { closedFolders, railCollapsed, toggleRail, toggleFolder }
}

type SelectedAnchor = { docId: string; id: string; seq: number }

function resolveJump(jumpTarget: JumpTarget | null, activeDocId: string | null) {
  if (!jumpTarget || jumpTarget.docId !== activeDocId) {
    return { heading: "", highlightQuery: "", rowStart: null as number | null, rowEnd: null as number | null }
  }
  return {
    heading: jumpTarget.heading,
    highlightQuery: jumpTarget.query,
    rowStart: jumpTarget.rowStart,
    rowEnd: jumpTarget.rowEnd,
  }
}

function resolveAnchor(
  activeDocId: string | null,
  visibleHeadings: DocHeading[],
  jumpHeading: string,
  selectedAnchor: SelectedAnchor | null,
): { anchorId: string | null; anchorSeq: number } {
  if (selectedAnchor && selectedAnchor.docId === activeDocId) {
    return { anchorId: selectedAnchor.id, anchorSeq: selectedAnchor.seq }
  }
  const matched = jumpHeading ? matchHeadingId(visibleHeadings, jumpHeading) : null
  return { anchorId: matched, anchorSeq: 0 }
}

function resolveDocMeta(
  list: DocsListResponse | null,
  activeDocId: string | null,
  content: DocContentResponse | null,
  headings: DocHeading[],
  jumpTarget: JumpTarget | null,
  selectedAnchor: SelectedAnchor | null,
) {
  const docs = list ? list.docs : []
  const activeTitle = docs.find((d) => d.doc_id === activeDocId)?.name ?? null
  const visibleHeadings =
    content && content.doc.doc_id === activeDocId
      ? content.kind === "slides"
        ? content.slides.map((slide) => {
            const text = slideHeadingText(slide)
            return { id: headingSlug(text), text }
          })
        : content.kind === "markdown"
          ? headings
          : []
      : []
  const jump = resolveJump(jumpTarget, activeDocId)
  const { anchorId, anchorSeq } = resolveAnchor(activeDocId, visibleHeadings, jump.heading, selectedAnchor)
  return {
    activeTitle,
    visibleHeadings,
    anchorId,
    anchorSeq,
    highlightQuery: jump.highlightQuery,
    rowStart: jump.rowStart,
    rowEnd: jump.rowEnd,
  }
}

export function Docs({ docId, tab }: { docId: string | null; tab: string | null }) {
  const { list, error: listError } = useDocsList()
  const [query, setQuery] = useState("")
  const { hits, searching } = useDocSearch(query)
  const { closedFolders, railCollapsed, toggleRail, toggleFolder } = useRailState()
  const [headings, setHeadings] = useState<DocHeading[]>([])
  const [selectedAnchor, setSelectedAnchor] = useState<SelectedAnchor | null>(null)
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null)
  const [activeHitKey, setActiveHitKey] = useState("")

  const docs = list ? list.docs : []
  const groups = useMemo(() => groupDocsByFolder(list?.docs ?? []), [list?.docs])
  const activeDocId = docId ?? docs[0]?.doc_id ?? null
  const { content, loading: loadingDoc, error: docError } = useDocContent(activeDocId, tab)
  const meta = resolveDocMeta(list, activeDocId, content, headings, jumpTarget, selectedAnchor)
  const anchor = useMemo(
    () => (meta.anchorId ? { id: meta.anchorId, seq: meta.anchorSeq } : null),
    [meta.anchorId, meta.anchorSeq],
  )

  const selectHeading = useCallback(
    (id: string) => {
      if (!activeDocId) return
      setSelectedAnchor((prev) => ({ docId: activeDocId, id, seq: (prev?.seq ?? 0) + 1 }))
    },
    [activeDocId],
  )

  const openDoc = useCallback((id: string) => {
    setJumpTarget(null)
    setSelectedAnchor(null)
    setActiveHitKey("")
    navigate(docsHash(id))
  }, [])

  const openHit = useCallback(
    (hit: DocSearchHit, key: string) => {
      setActiveHitKey(key)
      setSelectedAnchor(null)
      setJumpTarget({
        docId: hit.doc_id,
        heading: hit.heading,
        tab: hit.tab,
        rowStart: hit.row_start,
        rowEnd: hit.row_end,
        query: query.trim(),
      })
      navigate(docsHash(hit.doc_id, hit.tab || null))
    },
    [query],
  )

  const handleSelectTab = useCallback(
    (nextTab: string) => {
      if (!activeDocId) return
      setJumpTarget(null)
      navigate(docsHash(activeDocId, nextTab))
    },
    [activeDocId],
  )

  const clearSearch = useCallback(() => {
    setQuery("")
    setJumpTarget(null)
    setActiveHitKey("")
  }, [])

  return (
    <>
      <DocsHeader
        activeTitle={meta.activeTitle}
        docId={docId}
        list={list}
        onToggleRail={toggleRail}
        railCollapsed={railCollapsed}
      />

      <div className="flex min-h-0 flex-1">
        <aside
          className={cn(
            "flex w-full shrink-0 flex-col overflow-hidden md:w-[296px]",
            docId && "hidden",
            railCollapsed ? "md:hidden" : "md:flex",
          )}
        >
          <DocsSearchInput onChange={setQuery} onClear={clearSearch} query={query} />
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
            <DocsRailBody
              activeDocId={activeDocId}
              activeHitKey={activeHitKey}
              closedFolders={closedFolders}
              docId={docId}
              groups={groups}
              headings={meta.visibleHeadings}
              hits={hits}
              list={list}
              listError={listError}
              onOpenDoc={openDoc}
              onOpenHit={openHit}
              onSelectHeading={selectHeading}
              onToggleFolder={toggleFolder}
              query={query}
              resolvedAnchor={meta.anchorId}
              searching={searching}
            />
          </div>
        </aside>

        <section
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col",
            !docId && "hidden md:flex",
            !railCollapsed && "md:border-l",
          )}
        >
          <DocReader
            anchor={anchor}
            content={content}
            error={docError}
            highlightQuery={meta.highlightQuery}
            loading={loadingDoc}
            onHeadings={setHeadings}
            onSelectTab={handleSelectTab}
            rowEnd={meta.rowEnd}
            rowStart={meta.rowStart}
          />
        </section>
      </div>
    </>
  )
}
