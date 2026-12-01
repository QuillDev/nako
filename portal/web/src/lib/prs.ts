import { useEffect, useSyncExternalStore } from "react"
import { api } from "@/lib/api"
import { d, Decoder, type Infer } from "@/lib/decode"
import { subscriptions } from "./subscriptions"

export const PR_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]]*)?/g

export function prOf(href: string | undefined) {
  if (!href) return null
  const match = new RegExp(PR_URL.source).exec(href)
  return match && match.index === 0 ? { repo: match[1], number: Number(match[2]) } : null
}

const PrTone = d.enum(["ready", "pending", "failing", "merged", "muted"])
const PrStatus = d.enum(["conflict", "ci_failed", "changes_requested", "needs_your_review", "ready_to_merge", "draft", "pending", "merged"])

const PrCheck = d.object({ name: d.string(), url: d.string().default("") })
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
  session: d.string(), title: d.string().default(""), source: d.string().default("portal"),
  archived: d.boolean().default(false), explicit: d.boolean().default(false),
  group_name: d.string().optional(), lead_session: d.string().nullable().optional(),
  lead_title: d.string().optional(), lead_archived: d.boolean().optional(),
})
const PrStackNode = d.object({
  key: d.string(), number: d.number(), repo: d.string(), title: d.string(), url: d.string(),
  status: PrStatus, status_label: d.string(), tone: PrTone, depth: d.number().default(0),
  session: d.string().nullable().optional(), session_title: d.string().default(""),
  lead_session: d.string().nullable().optional(), lead_title: d.string().optional(), group_name: d.string().optional(),
})
const PrMergedParent = d.object({
  key: d.string(), url: d.string(), head: d.string(), retargeted: d.boolean().default(false),
  carries_old_commits: d.boolean().nullable().optional(), squash: d.boolean().default(false),
})
const PrQuickAction = d.object({ id: d.string(), label: d.string(), prompt: d.string() })
const PrItem = d.object({
  key: d.string(), repo: d.string(), number: d.number(), title: d.string(), url: d.string(),
  author: d.string(), mine: d.boolean(), draft: d.boolean().default(false),
  base: d.string(), head: d.string(), trunk: d.string().default("main"), updated_at: d.string().default(""),
  status: PrStatus, status_label: d.string(), tone: PrTone, reason: d.string().default(""),
  checks: PrChecks, review: PrReview, owner: PrOwner.nullable().optional(),
  stack_id: d.string(), depth: d.number().default(0), parent_key: d.string().nullable().optional(),
  child_keys: d.array(d.string()).default([]), merged_parent: PrMergedParent.nullable().optional(),
  stack: d.array(PrStackNode).default([]), quick_actions: d.array(PrQuickAction).default([]),
})
const PrStack = d.object({
  id: d.string(), kind: d.enum(["stack", "standalone"]),
  repos: d.array(d.string()).default([]),
  members: d.array(d.object({ key: d.string(), depth: d.number().default(0) })).default([]),
})
const StringListRecord = new Decoder<Record<string, string[]>>((input, path) => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {}
  const list = d.array(d.string())
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, list.read(v, [...path, k])]))
})
const PrsSnapshot = d.object({
  viewer: d.string(), taken_at: d.number(), stale: d.boolean().default(false),
  refreshing: d.boolean().default(false), readonly: d.boolean().default(false),
  window_days: d.number().default(0), error: d.string().nullable().optional(),
  prs: d.array(PrItem), stacks: d.array(PrStack), by_session: StringListRecord.default({}),
})
const ReviewChatResult = d.object({
  preview: d.boolean(), pr: d.string(), title: d.string(),
  prompt: d.string().optional(), session: d.string().nullable().optional(), url: d.string().optional(),
})

export type PrTone = Infer<typeof PrTone>
export type PrStatus = Infer<typeof PrStatus>
export type PrItem = Infer<typeof PrItem>
export type PrStack = Infer<typeof PrStack>
export type PrStackNode = Infer<typeof PrStackNode>
export type PrQuickAction = Infer<typeof PrQuickAction>
export type PrsSnapshot = Infer<typeof PrsSnapshot>
export type ReviewChatResult = Infer<typeof ReviewChatResult>
export type PrTab = "mine" | "reviewing" | "all" | "feed"
export type PrStatusFilter = "all" | "attention" | "ready"
export type PrGroupRow = { id: string; kind: "stack" | "standalone"; repos: string[]; members: PrItem[]; latestUpdated: number; staleOrDraft: boolean }

export const PR_DOT: Record<PrTone, string> = {
  ready: "bg-emerald-500", pending: "bg-amber-500", failing: "bg-destructive", merged: "bg-purple-500", muted: "bg-muted-foreground/50",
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

const STALE_MS = 14 * 86_400_000
const ATTENTION = new Set<PrStatus>(["ci_failed", "changes_requested", "conflict", "needs_your_review"])
const TONE_ORDER: PrTone[] = ["failing", "pending", "ready", "merged"]
const PULLFROG_LABELS: Record<string, string> = { approved: "Pullfrog approved", changes_requested: "Pullfrog changes", commented: "Pullfrog commented" }

export function updatedMs(pr: PrItem): number {
  const ms = pr.updated_at ? Date.parse(pr.updated_at) : NaN
  return Number.isNaN(ms) ? 0 : ms
}

export function shortAge(iso: string): string {
  const ms = iso ? Date.parse(iso) : NaN
  if (Number.isNaN(ms)) return ""
  const secs = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (secs < 60) return "now"
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return days < 30 ? `${days}d` : `${Math.floor(days / 30)}mo`
}

export function isStaleOrDraft(pr: PrItem): boolean {
  if (pr.draft) return true
  const ms = pr.status === "conflict" ? updatedMs(pr) : 0
  return ms > 0 && Date.now() - ms > STALE_MS
}

export const shortRepo = (repo: string) => repo.slice(repo.indexOf("/") + 1)

export const worstTone = (prs: PrItem[]): PrTone => TONE_ORDER.find(t => prs.some(p => p.tone === t)) ?? "muted"

export function ciLabel(pr: PrItem): string {
  const { state, failing, pending, total } = pr.checks
  if (state === "red") return `CI failed (${failing.length})`
  if (state === "pending") return `CI running (${pending.length}/${total})`
  if (state === "green") return total > 0 ? `CI green (${total})` : "CI green"
  return "No CI"
}

export function reviewLabel(pr: PrItem): string {
  const { review } = pr
  if (review.changes_requested_by.length) return `Changes by ${review.changes_requested_by[0]}`
  if (review.uses_pullfrog) return review.pullfrog_running ? "Pullfrog reviewing" : PULLFROG_LABELS[review.pullfrog] ?? "Pullfrog pending"
  if (review.approved_by.length) return `Approved by ${review.approved_by[0]}`
  return pr.mine ? "No reviews" : "Review requested"
}

export const needsAttention = (pr: PrItem): boolean => !pr.draft && ATTENTION.has(pr.status)

function matchesFilter(pr: PrItem, q: string) {
  if (!q) return true
  const needle = q.toLowerCase()
  return [pr.title, pr.repo, `#${pr.number}`, pr.head, pr.author, pr.status_label].some(v => v.toLowerCase().includes(needle))
}

/** Group visible PRs into stacks and standalones, ordered newest activity first (flat stack order). */
export function visiblePrGroups(data: PrsSnapshot | null, tab: PrTab, query: string, statusFilter: PrStatusFilter = "all"): PrGroupRow[] {
  if (!data || tab === "feed") return []
  const byKey = new Map(data.prs.map(p => [p.key, p]))
  const groups: PrGroupRow[] = []
  for (const stack of data.stacks) {
    const members = stack.members
      .map(m => byKey.get(m.key))
      .filter((pr): pr is PrItem =>
        pr !== undefined &&
        (tab === "all" || (tab === "mine" ? pr.mine : !pr.mine)) &&
        (statusFilter === "all" || (statusFilter === "attention" ? needsAttention(pr) : pr.status === "ready_to_merge")) &&
        matchesFilter(pr, query),
      )
    if (!members.length) continue
    groups.push({
      id: stack.id,
      kind: members.length > 1 || members.some(pr => Boolean(pr.merged_parent)) ? "stack" : "standalone",
      repos: stack.repos,
      members,
      latestUpdated: Math.max(...members.map(updatedMs)),
      staleOrDraft: members.every(isStaleOrDraft),
    })
  }
  return groups.toSorted((a, b) => b.latestUpdated - a.latestUpdated || a.id.localeCompare(b.id))
}

export function sessionPrList(data: PrsSnapshot | null, session: string): PrItem[] {
  const keys = data?.by_session[session]
  if (!data || !keys?.length) return []
  const byKey = new Map(data.prs.map(p => [p.key, p]))
  return keys.map(k => byKey.get(k)).filter((p): p is PrItem => Boolean(p))
}

export function attentionCount(data: PrsSnapshot | null): number {
  return data ? data.prs.filter(p => p.status === "needs_your_review" || p.status === "ci_failed" || p.status === "changes_requested").length : 0
}

const CACHE_KEY = "portal:prs:v1"
const FRESH_MS = 30_000

function readCachedSnapshot(): PrsSnapshot | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    return raw ? { ...PrsSnapshot.parse(JSON.parse(raw)), stale: true, refreshing: false } : null
  } catch {
    return null
  }
}

type State = { data: PrsSnapshot | null; error: string; refreshing: boolean }

let current: State = { data: readCachedSnapshot(), error: "", refreshing: false }
const changes = subscriptions()
let inflight: Promise<void> | null = null
let inflightPassive = false
let fetchSeq = 0
let lastActiveLoadedAt = 0
let loadedOlder = false
let watchers = 0

function set(next: State) {
  current = next
  changes.notify()
}

function prsPath(fresh: boolean, passive: boolean, includeOlder: boolean) {
  const params = new URLSearchParams()
  if (fresh) params.set("refresh", "1")
  if (passive) params.set("passive", "1")
  if (includeOlder) params.set("include_older", "1")
  const qs = params.toString()
  return qs ? `/api/prs?${qs}` : "/api/prs"
}

export function loadPrs(fresh = false, options?: { passive?: boolean; includeOlder?: boolean }): Promise<void> {
  const passive = Boolean(options?.passive) && !fresh
  const includeOlder = Boolean(options?.includeOlder) || loadedOlder
  if (options?.includeOlder) loadedOlder = true
  // A passive load can't stand in for an active one: only an active load asks the server to sync.
  if (!fresh && !options?.includeOlder && inflight && (passive || !inflightPassive)) return inflight
  const seq = ++fetchSeq
  const path = prsPath(fresh, passive, includeOlder)
  if (fresh || (!passive && (current.data?.refreshing || current.data?.stale))) set({ ...current, refreshing: true })
  const run = async () => {
    try {
      const raw = await api<unknown>(path)
      if (seq === fetchSeq) {
        const parsed = PrsSnapshot.parse(raw)
        if (!passive) lastActiveLoadedAt = Date.now()
        if (parsed.window_days === 0 && parsed.prs.length > 0 && includeOlder) loadedOlder = true
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(parsed)) } catch { /* ignore storage errors */ }
        set({ data: parsed, error: "", refreshing: parsed.refreshing })
      }
    } catch (error: unknown) {
      if (seq >= fetchSeq) set({ ...current, error: error instanceof Error ? error.message : String(error), refreshing: false })
    } finally {
      if (inflight === promise) inflight = null
    }
  }
  const promise = run()
  inflight = promise
  inflightPassive = passive
  return promise
}

export const reloadPrs = () => loadPrs(false, { passive: true })

const readIfOld = () => { if (Date.now() - lastActiveLoadedAt > FRESH_MS) void loadPrs(false) }
const handleVisibility = () => { if (document.visibilityState === "visible") readIfOld() }

export async function startReviewChat(pr: PrItem, options?: { prompt?: string; actionLabel?: string }): Promise<ReviewChatResult> {
  return ReviewChatResult.parse(
    await api<unknown>("/api/prs/review-chat", {
      method: "POST",
      body: {
        repo: pr.repo, number: pr.number, url: pr.url, title: pr.title, author: pr.author, base: pr.base, head: pr.head,
        ...(options?.prompt ? { prompt: options.prompt } : {}),
        ...(options?.actionLabel ? { action_label: options.actionLabel } : {}),
      },
    }),
  )
}

/** Cached + live PR snapshot. `enabled` screens ask for a sync when they open on an old copy. */
export function usePrs(enabled: boolean): State {
  const state = useSyncExternalStore(changes.subscribe, () => current)
  useEffect(() => {
    if (!enabled) return
    if (++watchers === 1) document.addEventListener("visibilitychange", handleVisibility)
    readIfOld()
    return () => {
      watchers = Math.max(0, watchers - 1)
      if (watchers === 0) document.removeEventListener("visibilitychange", handleVisibility)
    }
  }, [enabled])
  return state
}
