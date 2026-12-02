import { useEffect, useSyncExternalStore } from "react"
import { api } from "@/lib/api"
import { d, Decoder, type Infer } from "@/lib/decode"

const PrTone = d.enum(["ready", "pending", "failing", "merged", "muted"])
const PrStatus = d.enum([
  "conflict",
  "ci_failed",
  "changes_requested",
  "needs_your_review",
  "ready_to_merge",
  "draft",
  "pending",
  "merged",
])

const PrCheck = d.object({
  name: d.string(),
  url: d.string().default(""),
})

const PrChecks = d.object({
  state: d.enum(["green", "red", "pending", "none"]),
  total: d.number().default(0),
  failing: d.array(PrCheck).default([]),
  pending: d.array(PrCheck).default([]),
})

const PrReview = d.object({
  uses_pullfrog: d.boolean().default(false),
  pullfrog: d.enum(["approved", "changes_requested", "pending", "commented", "none"]).default("none"),
  pullfrog_running: d.boolean().default(false),
  pullfrog_approved_on_head: d.boolean().default(false),
  pullfrog_open_threads: d.number().default(0),
  approved_by: d.array(d.string()).default([]),
  changes_requested_by: d.array(d.string()).default([]),
  unresolved_threads: d.number().default(0),
})

const PrOwner = d.object({
  session: d.string(),
  title: d.string().default(""),
  source: d.string().default("portal"),
  archived: d.boolean().default(false),
  explicit: d.boolean().default(false),
  group_name: d.string().optional(),
  lead_session: d.string().nullable().optional(),
  lead_title: d.string().optional(),
  lead_archived: d.boolean().optional(),
})

const PrStackNode = d.object({
  key: d.string(),
  number: d.number(),
  repo: d.string(),
  title: d.string(),
  url: d.string(),
  status: PrStatus,
  status_label: d.string(),
  tone: PrTone,
  depth: d.number().default(0),
  session: d.string().nullable().optional(),
  session_title: d.string().default(""),
  lead_session: d.string().nullable().optional(),
  lead_title: d.string().optional(),
  group_name: d.string().optional(),
})

const PrMergedParent = d.object({
  key: d.string(),
  url: d.string(),
  head: d.string(),
  retargeted: d.boolean().default(false),
  carries_old_commits: d.boolean().nullable().optional(),
  squash: d.boolean().default(false),
})

const PrQuickAction = d.object({
  id: d.string(),
  label: d.string(),
  prompt: d.string(),
})

const PrItem = d.object({
  key: d.string(),
  repo: d.string(),
  number: d.number(),
  title: d.string(),
  url: d.string(),
  author: d.string(),
  mine: d.boolean(),
  draft: d.boolean().default(false),
  base: d.string(),
  head: d.string(),
  trunk: d.string().default("main"),
  updated_at: d.string().default(""),
  status: PrStatus,
  status_label: d.string(),
  tone: PrTone,
  reason: d.string().default(""),
  checks: PrChecks,
  review: PrReview,
  owner: PrOwner.nullable().optional(),
  stack_id: d.string(),
  depth: d.number().default(0),
  parent_key: d.string().nullable().optional(),
  child_keys: d.array(d.string()).default([]),
  merged_parent: PrMergedParent.nullable().optional(),
  stack: d.array(PrStackNode).default([]),
  quick_actions: d.array(PrQuickAction).default([]),
})

const PrStackMember = d.object({
  key: d.string(),
  depth: d.number().default(0),
})

const PrStack = d.object({
  id: d.string(),
  kind: d.enum(["stack", "standalone"]),
  repos: d.array(d.string()).default([]),
  members: d.array(PrStackMember).default([]),
})

const StringListRecord = new Decoder<Record<string, string[]>>((input, path) => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {}
  const listDecoder = d.array(d.string())
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(input)) {
    out[key] = listDecoder.read(value, [...path, key])
  }
  return out
})

const PrsSnapshot = d.object({
  viewer: d.string(),
  taken_at: d.number(),
  stale: d.boolean().default(false),
  refreshing: d.boolean().default(false),
  readonly: d.boolean().default(false),
  error: d.string().nullable().optional(),
  prs: d.array(PrItem),
  stacks: d.array(PrStack),
  by_session: StringListRecord.default({}),
})

export type PrTone = Infer<typeof PrTone>
export type PrStatus = Infer<typeof PrStatus>
export type PrItem = Infer<typeof PrItem>
export type PrStack = Infer<typeof PrStack>
export type PrStackNode = Infer<typeof PrStackNode>
export type PrQuickAction = Infer<typeof PrQuickAction>
export type PrsSnapshot = Infer<typeof PrsSnapshot>

export const PR_DOT: Record<PrTone, string> = {
  ready: "bg-emerald-500",
  pending: "bg-amber-500",
  failing: "bg-destructive",
  merged: "bg-purple-500",
  muted: "bg-muted-foreground/50",
}

export const PR_PILL: Record<PrStatus, string> = {
  conflict: "bg-destructive/12 text-destructive",
  ci_failed: "bg-destructive/12 text-destructive",
  changes_requested: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
  needs_your_review: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  ready_to_merge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  draft: "bg-muted text-muted-foreground",
  pending: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
  merged: "bg-purple-500/15 text-purple-700 dark:text-purple-400",
}

export const PR_TEXT: Record<PrStatus, string> = {
  conflict: "text-destructive",
  ci_failed: "text-destructive",
  changes_requested: "text-orange-600 dark:text-orange-400",
  needs_your_review: "text-amber-700 dark:text-amber-400",
  ready_to_merge: "text-emerald-600 dark:text-emerald-400",
  draft: "text-muted-foreground",
  pending: "text-muted-foreground",
  merged: "text-purple-600 dark:text-purple-400",
}

export function updatedMs(pr: PrItem): number {
  if (!pr.updated_at) return 0
  const ms = Date.parse(pr.updated_at)
  return Number.isNaN(ms) ? 0 : ms
}

export function shortRepo(repo: string) {
  const slash = repo.indexOf("/")
  return slash >= 0 ? repo.slice(slash + 1) : repo
}

export function worstTone(prs: PrItem[]): PrTone {
  if (prs.some(p => p.tone === "failing")) return "failing"
  if (prs.some(p => p.tone === "pending")) return "pending"
  if (prs.some(p => p.tone === "ready")) return "ready"
  if (prs.some(p => p.tone === "merged")) return "merged"
  return "muted"
}

export function ciLabel(pr: PrItem): string {
  const { state, failing, pending, total } = pr.checks
  if (state === "red") return `CI failed (${failing.length})`
  if (state === "pending") return `CI running (${pending.length}/${total})`
  if (state === "green") return total > 0 ? `CI green (${total})` : "CI green"
  return "No CI"
}

export function reviewLabel(pr: PrItem): string {
  const { review } = pr
  if (review.changes_requested_by.length > 0) return `Changes by ${review.changes_requested_by[0]}`
  if (review.uses_pullfrog) {
    if (review.pullfrog_running) return "Pullfrog reviewing"
    if (review.pullfrog === "approved") return "Pullfrog approved"
    if (review.pullfrog === "changes_requested") return "Pullfrog changes"
    if (review.pullfrog === "commented") return "Pullfrog commented"
    return "Pullfrog pending"
  }
  if (review.approved_by.length > 0) return `Approved by ${review.approved_by[0]}`
  return pr.mine ? "No reviews" : "Review requested"
}

export function sessionPrList(data: PrsSnapshot | null, session: string): PrItem[] {
  if (!data) return []
  const keys = data.by_session[session]
  if (!keys || keys.length === 0) return []
  const byKey = new Map(data.prs.map(p => [p.key, p]))
  const out: PrItem[] = []
  for (const key of keys) {
    const pr = byKey.get(key)
    if (pr) out.push(pr)
  }
  return out
}

const CACHE_KEY = "portal:prs:v1"
const FRESH_MS = 30_000

function readCachedSnapshot(): PrsSnapshot | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed = PrsSnapshot.parse(JSON.parse(raw))
    return { ...parsed, stale: true, refreshing: false }
  } catch {
    return null
  }
}

function writeCachedSnapshot(snapshot: PrsSnapshot) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(snapshot))
  } catch {
    // Ignore quota or storage errors in restricted environments.
  }
}

type State = {
  data: PrsSnapshot | null
  error: string
  refreshing: boolean
}

let current: State = { data: readCachedSnapshot(), error: "", refreshing: false }
const listeners = new Set<() => void>()
let inflight: Promise<void> | null = null
let inflightPassive = false
let fetchSeq = 0
let lastActiveLoadedAt = 0
let watchers = 0

function set(next: State) {
  current = next
  for (const listener of listeners) listener()
}

// A passive load can't stand in for an active one: only an active load asks the server to sync.
function canJoinInflight(passive: boolean): boolean {
  return inflight !== null && (passive || !inflightPassive)
}

function looksOutOfDate(): boolean {
  return Boolean(current.data?.refreshing || current.data?.stale)
}

function loadPrs(fresh = false, options?: { passive?: boolean }): Promise<void> {
  const passive = Boolean(options?.passive) && !fresh
  if (!fresh && canJoinInflight(passive)) return inflight as Promise<void>
  const seq = ++fetchSeq
  const params = new URLSearchParams()
  if (fresh) params.set("refresh", "1")
  if (passive) params.set("passive", "1")
  const qs = params.toString()
  const path = qs ? `/api/prs?${qs}` : "/api/prs"
  if (fresh || (!passive && looksOutOfDate())) {
    set({ ...current, refreshing: true })
  }
  const run = async (): Promise<void> => {
    try {
      const raw = await api<unknown>(path)
      if (seq >= fetchSeq) {
        const parsed = PrsSnapshot.parse(raw)
        const now = Date.now()
        if (!passive) lastActiveLoadedAt = now
        writeCachedSnapshot(parsed)
        set({ data: parsed, error: "", refreshing: parsed.refreshing })
      }
    } catch (error: unknown) {
      if (seq >= fetchSeq) {
        set({ ...current, error: error instanceof Error ? error.message : String(error), refreshing: false })
      }
    } finally {
      if (inflight === promise) inflight = null
    }
  }
  const promise = run()
  inflight = promise
  inflightPassive = passive
  return promise
}

export function reloadPrs(): Promise<void> {
  return loadPrs(false, { passive: true })
}

// The server keeps the list fresh on its own and pushes "prs.changed" when a sync lands. A screen
// that shows PRs only asks once when it opens (or comes back into view) so a stale copy starts a sync.
function readIfOld() {
  if (Date.now() - lastActiveLoadedAt > FRESH_MS) void loadPrs(false)
}

function handleVisibility() {
  if (document.visibilityState === "visible") readIfOld()
}

function retainWatcher() {
  watchers += 1
  if (watchers === 1) document.addEventListener("visibilitychange", handleVisibility)
  readIfOld()
  return () => {
    watchers = Math.max(0, watchers - 1)
    if (watchers === 0) document.removeEventListener("visibilitychange", handleVisibility)
  }
}

/** Cached + live PR snapshot. `enabled` screens ask for a sync when they open on an old copy. */
export function usePrs(enabled: boolean): State {
  const state = useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => current,
  )
  useEffect(() => {
    if (enabled) return retainWatcher()
  }, [enabled])
  return state
}
