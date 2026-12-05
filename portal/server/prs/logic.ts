/**
 * Pure PR tracker logic ported from portal/dashboard/portal/prs.py: GitHub nodes into the PR view.
 * Every access goes through ./py.ts so odd inputs fail with the same Python error type and message.
 */
import {
  type Dict,
  DIGIT,
  PyDict,
  PyError,
  TupleDict,
  WORD,
  add,
  at,
  compare,
  contains,
  eq,
  get,
  hashKey,
  isDict,
  iter,
  join,
  len,
  lower,
  partition,
  replaceAll,
  repr,
  sorted,
  slice,
  startswith,
  endswith,
  str,
  strip,
  sub,
  toInt,
  truthy,
  isoToTimestamp,
  toObject,
  put,
  upper as upperStr,
  typeName as typeOf,
  split1 as splitOnce,
} from "./py.ts";

/** `a or b`; b may be a thunk so it is only evaluated when Python would evaluate it. */
export const or = (a: unknown, b: unknown): unknown => (truthy(a) ? a : typeof b === "function" ? (b as () => unknown)() : b);
const valueError = (message: string) => new PyError("ValueError", message);

const W = `[${WORD}]`;
const SEG = `[${W}.\\-]+`;
const D = `[${DIGIT}]`;
/** PR_URL_RE: github\.com/([\w.-]+/[\w.-]+)/pull/(\d+) */
export const prUrlRe = (flags = "") => new RegExp(`github\\.com/(${SEG}/${SEG})/pull/(${D}+)`, `v${flags}`);
const PR_KEY_RE = new RegExp(`^(${SEG}/${SEG})#(${D}+)(?=\\n?$)`, "v");
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const MUTATION_RE = new RegExp(`(?<!${W})mutation(?!${W})`, "v");

export const INTERACTIVE_SOURCES = ["portal", "desktop", "slack", "discord", "tui", "cli"];
export const META_CHECKS = ["pullfrog", "protect-branch", "vercel", "vercel preview comments"];
export const RECENT_CONFLICT_WINDOW_S = 14 * 86_400;

export class ReadOnlyViolation extends PyError {
  constructor(message: string) {
    super("ReadOnlyViolation", message);
  }
}

export class PRError extends PyError {
  constructor(message: string) {
    super("PRError", message);
  }
}

type Ref = [string, number | bigint, string];

/** Parse a PR reference from a dict, URL, or `owner/repo#123` string -> (repo, number, url). */
export function parsePrRef(value: unknown): Ref {
  if (isDict(value)) {
    const rawUrl = strip(str(or(get(value, "url"), "")));
    const rawPr = strip(str(or(get(value, "pr"), "")));
    const repo = strip(str(or(get(value, "repo"), "")));
    const number = get(value, "number");
    if (repo && number !== null) return validatedRef(repo, number, rawUrl);
    if (rawPr) return parsePrRef(rawPr);
    if (rawUrl) return parsePrRef(rawUrl);
    throw valueError("Provide repo + number, pr ('owner/repo#123'), or a GitHub PR url");
  }
  const text = strip(str(or(value, "")));
  let m = prUrlRe().exec(text);
  if (m) return validatedRef(m[1]!, toInt(m[2]), `https://github.com/${m[1]}/pull/${m[2]}`);
  m = PR_KEY_RE.exec(text);
  if (m) return validatedRef(m[1]!, toInt(m[2]), "");
  throw valueError("PR must be 'owner/repo#123' or a GitHub pull request URL");
}

export function validatedRef(repo: string, number: unknown, _url = ""): Ref {
  const name = partition(repo, "/")[2];
  if (!REPO_RE.test(repo) || name === "." || name === ".." || name.includes("..")) {
    throw valueError(`Invalid repo ${repr(repo)}; expected 'owner/repo'`);
  }
  if (typeof number === "boolean") throw valueError("PR number must be a positive integer");
  let num: number | bigint;
  try {
    num = toInt(number);
  } catch (error) {
    if (error instanceof PyError && (error.type === "ValueError" || error.type === "TypeError")) {
      throw valueError("PR number must be a positive integer");
    }
    throw error;
  }
  if (num <= 0) throw valueError("PR number must be a positive integer");
  return [repo, num, `https://github.com/${repo}/pull/${num}`];
}

/** Refuse any gh invocation that is not a read-only `gh api` query. */
export function checkReadOnly(args: unknown[]): void {
  if (!args.length || !eq(args[0], "api")) throw new ReadOnlyViolation(`only \`gh api\` reads are allowed, got ${repr(args.slice(0, 2))}`);
  const joined = join(" ", args);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (contains(["-X", "--method"], arg) && (i + 1 >= args.length || !eq(upperOf(args[i + 1]), "GET"))) {
      throw new ReadOnlyViolation(`method ${i + 1 < args.length ? str(args[i + 1]) : "?"} is not allowed`);
    }
    if (startswith(arg, "--method=") && !eq(upperOf(at(splitOnce(arg as string, "="), 1)), "GET")) {
      throw new ReadOnlyViolation(`${str(arg)} is not allowed`);
    }
  }
  if (args.length > 1 && eq(args[1], "graphql") && MUTATION_RE.test(joined)) {
    throw new ReadOnlyViolation("graphql mutations are not allowed");
  }
  if (
    args.length > 1 &&
    !eq(args[1], "graphql") &&
    args.some(a => contains(["-f", "-F", "--field", "--raw-field", "--input"], a)) &&
    !contains(args, "-X") &&
    !contains(args, "--method")
  ) {
    throw new ReadOnlyViolation("REST fields without an explicit GET would POST");
  }
}

function upperOf(v: unknown): string {
  if (typeof v !== "string") throw new PyError("AttributeError", `'${typeOf(v)}' object has no attribute 'upper'`);
  return upperStr(v);
}

export function isBot(login: unknown): boolean {
  const who = or(login, "");
  return startswith(who, "pullfrog") || endswith(who, "[bot]");
}

export function isPullfrog(login: unknown): boolean {
  return startswith(lower(or(login, "")), "pullfrog");
}

const STATUS_BUCKET = new Map([["SUCCESS", "pass"], ["FAILURE", "fail"], ["ERROR", "fail"]]);
const CHECK_BUCKET = new Map([
  ["SUCCESS", "pass"],
  ["NEUTRAL", "pass"],
  ["SKIPPED", "skip"],
  ["FAILURE", "fail"],
  ["TIMED_OUT", "fail"],
  ["CANCELLED", "fail"],
  ["ACTION_REQUIRED", "fail"],
  ["STARTUP_FAILURE", "fail"],
  ["STALE", "pending"],
]);

export function checkBucket(node: unknown): string {
  if (eq(get(node, "__typename"), "StatusContext")) {
    return STATUS_BUCKET.get(str(or(get(node, "state"), ""))) ?? "pending";
  }
  if (!eq(get(node, "status"), "COMPLETED")) return "pending";
  return CHECK_BUCKET.get(str(or(get(node, "conclusion"), ""))) ?? "pending";
}

const firstCommit = (node: unknown) => or(get(at(or(get(get(node, "commits", {}), "nodes"), () => [{}]), 0), "commit"), {});

export function normalizePr(node: unknown, source: unknown): Dict {
  const commit = firstCommit(node);
  const rollup = or(get(commit, "statusCheckRollup"), {});
  const latest = new PyDict<[unknown, Dict]>();
  for (const c of iter(or(get(or(get(rollup, "contexts"), {}), "nodes"), []))) {
    const name = or(get(c, "name"), () => or(get(c, "context"), "?"));
    const state = checkBucket(c);
    const order = state === "pending" ? "~" : or(get(c, "completedAt"), "");
    if (!latest.has(name) || compare(order, ">=", at(latest.at(name), 0))) {
      latest.set(name, [order, { name, state, url: or(get(c, "detailsUrl"), () => get(c, "targetUrl")) }]);
    }
  }
  const checks = latest.values().map(([, row]) => row);
  const requested: unknown[] = [];
  for (const r of iter(or(get(or(get(node, "reviewRequests"), {}), "nodes"), []))) {
    const who = or(get(r, "requestedReviewer"), {});
    const name = or(get(who, "login"), () => get(who, "slug"));
    if (truthy(name)) requested.push(name);
  }
  const reviews: Dict[] = [];
  for (const r of iter(or(get(or(get(node, "reviews"), {}), "nodes"), []))) {
    reviews.push({
      author: or(get(or(get(r, "author"), {}), "login"), ""),
      state: or(get(r, "state"), ""),
      at: or(get(r, "submittedAt"), ""),
      commit: or(get(or(get(r, "commit"), {}), "oid"), ""),
      body: slice(or(get(r, "body"), ""), null, 400),
      url: or(get(r, "url"), ""),
    });
  }
  const threads: Dict[] = [];
  for (const t of iter(or(get(or(get(node, "reviewThreads"), {}), "nodes"), []))) {
    const first = at(or(get(or(get(t, "comments"), {}), "nodes"), () => [{}]), 0);
    threads.push({
      resolved: truthy(get(t, "isResolved")),
      outdated: truthy(get(t, "isOutdated")),
      path: or(get(t, "path"), ""),
      line: get(t, "line"),
      author: or(get(or(get(first, "author"), {}), "login"), ""),
      body: slice(or(get(first, "body"), ""), null, 240),
      url: or(get(first, "url"), ""),
    });
  }
  const baseChanges: Dict[] = [];
  for (const ev of iter(or(get(or(get(node, "timelineItems"), {}), "nodes"), []))) {
    if (truthy(get(ev, "previousRefName"))) {
      baseChanges.push({ from: get(ev, "previousRefName"), to: get(ev, "currentRefName"), at: get(ev, "createdAt") });
    }
  }
  const repo = at(at(node, "repository"), "nameWithOwner");
  const trunk = or(get(or(get(at(node, "repository"), "defaultBranchRef"), {}), "name"), "main");
  return {
    node_id: or(get(node, "id"), ""),
    key: `${str(repo)}#${str(at(node, "number"))}`,
    repo,
    number: at(node, "number"),
    title: at(node, "title"),
    url: at(node, "url"),
    body: slice(or(get(node, "body"), ""), null, 4000),
    author: or(get(or(get(node, "author"), {}), "login"), ""),
    draft: truthy(get(node, "isDraft")),
    created_at: or(get(node, "createdAt"), ""),
    updated_at: or(get(node, "updatedAt"), ""),
    trunk,
    base: or(get(node, "baseRefName"), trunk),
    head: or(get(node, "headRefName"), ""),
    base_oid: or(or(get(or(get(or(get(node, "baseRef"), {}), "target"), {}), "oid"), () => get(node, "baseRefOid")), ""),
    head_oid: or(or(get(node, "headRefOid"), () => get(commit, "oid")), ""),
    rollup_state: or(get(rollup, "state"), ""),
    last_commit_at: or(get(commit, "committedDate"), ""),
    mergeable: or(get(node, "mergeable"), "UNKNOWN"),
    merge_state: or(get(node, "mergeStateStatus"), "UNKNOWN"),
    review_decision: or(get(node, "reviewDecision"), ""),
    additions: toInt(or(get(node, "additions"), 0)),
    deletions: toInt(or(get(node, "deletions"), 0)),
    changed_files: toInt(or(get(node, "changedFiles"), 0)),
    review_requested: requested,
    source,
    checks,
    reviews,
    threads,
    base_changes: baseChanges,
    ahead_by: 0,
    behind_by: 0,
  };
}

/** datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp(), or 0.0. */
export function parseIsoTs(iso: unknown): number {
  if (!truthy(iso)) return 0;
  return isoToTimestamp(replaceAll(iso, "Z", "+00:00")) ?? 0;
}

const RATE_LIMIT_NEEDLES = ["rate limit", "secondary rate", "abuse detection", "http 429", "http 403", "api rate limit exceeded"];
export function isRateLimitError(message: unknown): boolean {
  const text = lower(or(message, ""));
  return RATE_LIMIT_NEEDLES.some(needle => contains(text, needle));
}

export function mergeRateLimit(cur: unknown, sample: unknown): unknown {
  if (!isDict(sample)) return cur;
  const base = truthy(cur) ? get(cur, "points_used", 0) : 0;
  const points = add(base, toInt(or(get(sample, "points_used"), () => or(get(sample, "cost"), 0))));
  return { remaining: get(sample, "remaining"), limit: get(sample, "limit"), resetAt: get(sample, "resetAt"), points_used: points };
}

export function indexEntry(node: unknown, source: unknown): Dict | null {
  if (!truthy(node) || !truthy(get(node, "number")) || !truthy(get(node, "repository"))) return null;
  const repo = at(at(node, "repository"), "nameWithOwner");
  const commit = firstCommit(node);
  const rollup = or(get(commit, "statusCheckRollup"), {});
  return {
    node_id: or(get(node, "id"), ""),
    key: `${str(repo)}#${str(at(node, "number"))}`,
    repo,
    number: at(node, "number"),
    updated_at: or(get(node, "updatedAt"), ""),
    draft: truthy(get(node, "isDraft")),
    head_oid: or(or(get(node, "headRefOid"), () => get(commit, "oid")), ""),
    base: or(get(node, "baseRefName"), ""),
    base_oid: or(get(or(get(or(get(node, "baseRef"), {}), "target"), {}), "oid"), ""),
    rollup_state: or(get(rollup, "state"), ""),
    source,
  };
}

export function needsRehydrate(prev: unknown, entry: unknown, now: number): boolean {
  if (prev === null || prev === undefined) return true;
  if (!eq(get(prev, "updated_at"), at(entry, "updated_at"))) return true;
  if (!eq(truthy(get(prev, "draft")), at(entry, "draft"))) return true;
  if (!eq(get(prev, "head_oid"), at(entry, "head_oid"))) return true;
  if (truthy(at(entry, "base")) && !eq(get(prev, "base"), at(entry, "base"))) return true;
  if (!eq(get(prev, "index_rollup_state", get(prev, "rollup_state")), at(entry, "rollup_state"))) return true;
  if (contains([null, "", "UNKNOWN"], get(prev, "mergeable"))) return true;
  if (iter(or(get(prev, "checks"), [])).some(c => eq(get(c, "state"), "pending"))) return true;
  if (
    eq(at(entry, "source"), "mine") &&
    !eq(get(prev, "mergeable"), "CONFLICTING") &&
    truthy(at(entry, "base_oid")) &&
    !eq(get(prev, "base_oid"), at(entry, "base_oid"))
  ) {
    const updated = parseIsoTs(at(entry, "updated_at"));
    if (updated && sub(now, updated) <= RECENT_CONFLICT_WINDOW_S) return true;
  }
  return false;
}

// --- Stack grouping ---

export function mergedParentCandidates(prs: unknown[], merged: unknown[]): Array<[unknown, unknown]> {
  const byHead = new TupleDict<unknown>();
  for (const m of sorted(merged, item => or(get(item, "merged_at"), ""))) byHead.set([at(m, "repo"), at(m, "head")], m);
  const out: Array<[unknown, unknown]> = [];
  for (const pr of prs) {
    const names = [at(pr, "base")];
    for (const c of iter(or(get(pr, "base_changes"), []))) if (truthy(get(c, "from"))) names.push(at(c, "from"));
    for (const name of names) {
      const parent = byHead.get([at(pr, "repo"), name]) ?? null;
      if (truthy(parent) && !eq(name, get(pr, "trunk")) && !eq(at(parent, "number"), at(pr, "number"))) {
        out.push([pr, parent]);
        break;
      }
    }
  }
  return out;
}

type Relation = { parent: unknown; children: unknown[]; pairs: unknown[]; merged_parent: Dict | null };
type Member = { key: unknown; depth: number };
export type Group = { id: unknown; kind: string; members: Member[]; repos: unknown[] };

/** Group PRs into stacks (parent -> child trees) and standalone PRs. */
export function buildStacks(prs: unknown[], merged: unknown[] = []): [Group[], PyDict<Relation>] {
  const byKey = new PyDict<unknown>();
  for (const p of prs) byKey.set(at(p, "key"), p);
  const byHead = new TupleDict<unknown>();
  for (const p of prs) byHead.set([at(p, "repo"), at(p, "head")], p);
  const rel = new PyDict<Relation>();
  for (const p of prs) rel.set(at(p, "key"), { parent: null, children: [], pairs: [], merged_parent: null });

  for (const pr of prs) {
    const parent = byHead.get([at(pr, "repo"), at(pr, "base")]) ?? null;
    if (truthy(parent) && !eq(at(parent, "key"), at(pr, "key")) && !eq(at(pr, "base"), get(pr, "trunk"))) {
      rel.at(at(pr, "key")).parent = at(parent, "key");
      rel.at(at(parent, "key")).children.push(at(pr, "key"));
    }
  }

  for (const [pr, parent] of mergedParentCandidates(prs, merged)) {
    if (truthy(rel.at(at(pr, "key")).parent)) continue;
    const carries = get(or(get(pr, "contains_merged_parent"), {}), at(parent, "key"));
    rel.at(at(pr, "key")).merged_parent = {
      key: at(parent, "key"),
      url: at(parent, "url"),
      head: at(parent, "head"),
      retargeted: !eq(at(pr, "base"), at(parent, "head")),
      carries_old_commits: carries,
      squash: truthy(get(parent, "squash")),
    };
  }

  const known = new TupleDict<unknown>();
  for (const p of prs) known.set([at(p, "repo"), at(p, "number")], at(p, "key"));
  for (const pr of prs) {
    const body = or(get(pr, "body"), "");
    if (typeof body !== "string") throw new PyError("TypeError", `expected string or bytes-like object, got '${typeOf(body)}'`);
    for (const match of body.matchAll(prUrlRe("g"))) {
      const other = known.get([match[1], toInt(match[2])]) ?? null;
      if (truthy(other) && !eq(other, at(pr, "key")) && !eq(at(byKey.at(other), "repo"), at(pr, "repo"))) {
        for (const [a, b] of [[at(pr, "key"), other], [other, at(pr, "key")]] as const) {
          const pairs = rel.at(a).pairs;
          if (!contains(pairs, b)) pairs.push(b);
        }
      }
    }
  }

  const root = new PyDict<unknown>();
  for (const k of byKey.keys()) root.set(k, k);
  const find = (k: unknown) => {
    while (!eq(root.at(k), k)) {
      root.set(k, root.at(root.at(k)));
      k = root.at(k);
    }
    return k;
  };
  for (const [key, r] of rel.entries()) {
    for (const other of [...(truthy(r.parent) ? [r.parent] : []), ...r.pairs]) {
      const target = find(other);
      root.set(find(key), target);
    }
  }

  const comps = new PyDict<unknown[]>();
  for (const key of sorted(byKey.keys(), k => [at(byKey.at(k), "repo"), at(byKey.at(k), "number")])) {
    comps.setdefault(find(key), []).push(key);
  }

  const walk = (key: unknown, depth: number, seen: Set<string>, members: Member[]) => {
    const h = hashKey(key, "set element");
    if (seen.has(h)) return;
    seen.add(h);
    members.push({ key, depth });
    for (const child of sorted(rel.at(key).children, item => at(byKey.at(item), "number"))) walk(child, depth + 1, seen, members);
  };

  const groups: Group[] = [];
  for (const keys of comps.values()) {
    const members: Member[] = [];
    const seen = new Set<string>();
    for (const key of keys) if (!truthy(rel.at(key).parent)) walk(key, 0, seen, members);
    for (const key of keys) walk(key, 0, seen, members);
    const stacked = keys.length > 1 || keys.some(k => truthy(rel.at(k).merged_parent));
    const repos = new PyDict<unknown>();
    for (const k of keys) {
      const repo = at(byKey.at(k), "repo");
      hashKey(repo, "set element");
      repos.setdefault(repo, repo);
    }
    groups.push({ id: members[0]!.key, kind: stacked ? "stack" : "standalone", members, repos: sorted(repos.keys()) });
  }
  const order = sorted(groups, g => [g.kind !== "stack", g.id]);
  groups.splice(0, groups.length, ...order);
  return [groups, rel];
}

/** rel as the JSON object Python's json.dumps writes. */
export const relationsObject = (rel: PyDict<Relation>) => toObject(rel);

// --- Deterministic status evaluation ---

export function withholds(body: unknown): boolean {
  const text = lower(or(body, ""));
  return contains(text, "withhold") || contains(text, "not approving") || contains(text, "approval withheld");
}

export type CiSummary = { state: string; failing: Dict[]; pending: Dict[]; total: number };

export function ciSummary(pr: unknown): CiSummary {
  const real = iter(or(get(pr, "checks"), [])).filter(c => !contains(META_CHECKS, lower(or(get(c, "name"), ""))));
  const failing = real.filter(c => eq(get(c, "state"), "fail")).map(c => ({ name: at(c, "name"), url: or(get(c, "url"), "") }));
  const pending = real.filter(c => eq(get(c, "state"), "pending")).map(c => ({ name: at(c, "name"), url: or(get(c, "url"), "") }));
  const state = failing.length ? "red" : pending.length ? "pending" : !real.length ? "none" : "green";
  return { state, failing, pending, total: real.length };
}

export type ReviewSummary = {
  uses_pullfrog: unknown;
  pullfrog: string;
  pullfrog_running: boolean;
  pullfrog_approved_on_head: boolean;
  pullfrog_open_threads: number;
  approved_by: unknown[];
  changes_requested_by: unknown[];
  unresolved_threads: number;
};

export function reviewSummary(pr: unknown, viewer: unknown, usesPullfrog: unknown): ReviewSummary {
  const head = or(get(pr, "head_oid"), "");
  const reviews = sorted(iter(or(get(pr, "reviews"), [])), r => or(get(r, "at"), ""));
  const pfReviews = reviews.filter(r => isPullfrog(get(r, "author")));
  const pfOnHead = pfReviews.filter(r => eq(get(r, "commit"), head));
  let approvedOnHead = false;
  for (const r of pfOnHead) {
    if (eq(get(r, "state"), "APPROVED")) approvedOnHead = true;
    else if (eq(get(r, "state"), "CHANGES_REQUESTED") || (eq(get(r, "state"), "COMMENTED") && withholds(get(r, "body", "")))) approvedOnHead = false;
  }
  const pfVerdicts = pfReviews.filter(r => contains(["APPROVED", "CHANGES_REQUESTED"], get(r, "state")));
  const pfLatest = pfVerdicts.length ? pfVerdicts[pfVerdicts.length - 1] : null;
  let pfCheck: unknown = null;
  for (const c of iter(or(get(pr, "checks"), []))) {
    if (eq(lower(or(get(c, "name"), "")), "pullfrog")) {
      pfCheck = c;
      break;
    }
  }
  const pfRunning = truthy(pfCheck) && eq(get(pfCheck, "state"), "pending");
  let pfState: string;
  if (pfRunning) pfState = "pending";
  else if (approvedOnHead) pfState = "approved";
  else if (truthy(pfLatest) && eq(get(pfLatest, "state"), "CHANGES_REQUESTED")) pfState = "changes_requested";
  else if (pfReviews.length) pfState = "commented";
  else pfState = "none";

  const humanLatest = new PyDict<unknown>();
  for (const r of reviews) {
    const who = or(get(r, "author"), "");
    if (truthy(who) && !eq(who, viewer) && !isBot(who) && contains(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"], get(r, "state"))) {
      humanLatest.set(who, at(r, "state"));
    }
  }
  const threads = or(get(pr, "threads"), []);
  const unresolved = iter(threads).filter(t => !truthy(get(t, "resolved")));
  const pfOpenThreads = unresolved.filter(t => isPullfrog(get(t, "author")));
  return {
    uses_pullfrog: usesPullfrog,
    pullfrog: pfState,
    pullfrog_running: pfRunning,
    pullfrog_approved_on_head: approvedOnHead,
    pullfrog_open_threads: pfOpenThreads.length,
    approved_by: sorted(humanLatest.entries().filter(([, s]) => eq(s, "APPROVED")).map(([w]) => w)),
    changes_requested_by: sorted(humanLatest.entries().filter(([, s]) => eq(s, "CHANGES_REQUESTED")).map(([w]) => w)),
    unresolved_threads: unresolved.length,
  };
}

export type Evaluation = { status: string; label: string; tone: string; reason: string; ci: CiSummary; review: ReviewSummary };

/** Return deterministic status, label, tone, reason, checks, and review summary. */
export function evaluatePr(pr: unknown, relation: unknown, viewer: unknown, usesPullfrog: unknown): Evaluation {
  const ci = ciSummary(pr);
  const rev = reviewSummary(pr, viewer, usesPullfrog);
  const mine = eq(lower(or(get(pr, "author"), "")), lower(viewer));
  const reviewReq = iter(or(get(pr, "review_requested"), [])).some(who => eq(lower(or(who, "")), lower(viewer)));
  const out = (status: string, label: string, tone: string, reason: string): Evaluation => ({ status, label, tone, reason, ci, review: rev });

  if (!mine && (reviewReq || eq(get(pr, "source"), "review_requested")) && !truthy(get(pr, "draft"))) {
    const via = reviewReq ? "" : " (via team)";
    return out("needs_your_review", "needs your review", "pending", `${str(at(pr, "author"))} requested review${via}`);
  }
  const mp = get(relation, "merged_parent");
  if (truthy(mp) && (truthy(get(mp, "carries_old_commits")) || !truthy(get(mp, "retargeted")))) {
    return out("conflict", "conflict", "failing", `parent ${str(at(mp, "key"))} merged; rebase onto ${str(get(pr, "trunk", "main"))}`);
  }
  if (eq(get(pr, "mergeable"), "CONFLICTING")) return out("conflict", "conflict", "failing", `conflicts with ${str(at(pr, "base"))}`);
  if (truthy(get(relation, "parent")) && compare(or(get(pr, "behind_by"), 0), ">", 0)) {
    return out("conflict", "conflict", "failing", `behind parent ${str(at(pr, "base"))} by ${str(at(pr, "behind_by"))} commit(s)`);
  }
  if (ci.state === "red") {
    return out("ci_failed", "ci failed", "failing", `failed: ${join(", ", ci.failing.slice(0, 3).map(c => c.name))}`);
  }
  if (truthy(rev.uses_pullfrog) && mine && (rev.pullfrog_open_threads > 0 || (rev.pullfrog === "changes_requested" && !rev.pullfrog_approved_on_head))) {
    const bits: string[] = [];
    if (rev.pullfrog === "changes_requested") bits.push("pullfrog requested changes");
    if (rev.pullfrog_open_threads) bits.push(`${rev.pullfrog_open_threads} open thread(s)`);
    return out("changes_requested", "changes requested", "failing", bits.join("; "));
  }
  if (rev.changes_requested_by.length) {
    return out("changes_requested", "changes requested", "failing", `changes by ${join(", ", rev.changes_requested_by)}`);
  }
  if (truthy(get(pr, "draft"))) return out("draft", "draft", "muted", "draft pull request");
  if (ci.state === "pending") return out("pending", "ci running", "pending", `${ci.pending.length} of ${ci.total} checks running`);
  if (truthy(rev.uses_pullfrog) && mine && !rev.pullfrog_approved_on_head) {
    return out("pending", "review pending", "pending", rev.pullfrog_running ? "pullfrog reviewing head" : "awaiting pullfrog approval on head");
  }
  const holds: string[] = [];
  if (truthy(get(relation, "parent"))) holds.push(`waiting on parent ${str(at(relation, "parent"))}`);
  if (!eq(get(pr, "base"), get(pr, "trunk")) && !truthy(get(relation, "parent"))) holds.push(`base ${str(at(pr, "base"))} is not ${str(get(pr, "trunk"))}`);
  if (!contains(["CLEAN", "HAS_HOOKS", "UNSTABLE", "UNKNOWN"], get(pr, "merge_state"))) holds.push(`merge state ${lower(str(get(pr, "merge_state")))}`);
  if (holds.length) return out("pending", "waiting", "pending", holds.join("; "));
  return out("ready_to_merge", "ready to merge", "ready", "checks green and ready to merge");
}

export type QuickAction = { id: string; label: string; prompt: string };

/** Contextual agent-first quick prompts to drop into the chat composer. */
export function quickActionsFor(pr: unknown, ev: unknown, relation: unknown): QuickAction[] {
  const ref = `${str(at(pr, "repo"))}#${str(at(pr, "number"))}`;
  const actions: QuickAction[] = [];
  const status = at(ev, "status");
  if (eq(status, "conflict")) {
    if (truthy(get(relation, "parent")) || truthy(get(relation, "merged_parent"))) {
      const target = truthy(get(relation, "merged_parent")) ? at(pr, "trunk") : at(pr, "base");
      actions.push({ id: "rebase-parent", label: "Rebase on parent", prompt: `Rebase PR ${ref} onto ${str(target)}, resolve any conflicts, and push.` });
    } else {
      actions.push({ id: "resolve-conflicts", label: "Resolve conflicts", prompt: `Rebase PR ${ref} onto ${str(at(pr, "base"))}, resolve the merge conflicts, and push.` });
    }
  }
  if (eq(at(at(ev, "ci"), "state"), "red")) {
    const failing = join(", ", iter(slice(at(at(ev, "ci"), "failing"), null, 3)).map(c => at(c, "name")));
    actions.push({ id: "fix-ci", label: "Fix failing CI", prompt: `Inspect the failing CI checks on PR ${ref} (${failing}), fix them, and push.` });
  }
  if (eq(status, "changes_requested") || compare(at(at(ev, "review"), "unresolved_threads"), ">", 0)) {
    actions.push({ id: "address-threads", label: "Address review threads", prompt: `Read and address the open review threads on PR ${ref}, reply with what changed, and push.` });
  }
  if (eq(status, "needs_your_review")) {
    actions.push({ id: "review-pr", label: "Review this PR", prompt: `Review PR ${ref} (${str(at(pr, "title"))}) and summarize any bugs, risks, or suggested changes.` });
  }
  if (truthy(get(relation, "parent")) && !actions.some(a => a.id === "rebase-parent")) {
    actions.push({ id: "rebase-parent", label: "Rebase on parent", prompt: `Rebase PR ${ref} onto its parent branch ${str(at(pr, "base"))} and push.` });
  }
  if (eq(status, "ready_to_merge") && !actions.length) {
    actions.push({ id: "check-merge", label: "Check merge readiness", prompt: `Verify PR ${ref} is still green and ready to merge.` });
  }
  if (!actions.length) {
    actions.push({ id: "check-status", label: "Check PR status", prompt: `Check the latest CI and review status on PR ${ref} and tell me what's left.` });
  }
  return actions.slice(0, 3);
}

// --- Owner ranking (inputs come from the read-only state.db scan) ---

export type ChatEntry = {
  chat: unknown;
  source: unknown;
  sessions: unknown[];
  mentions: number;
  created: boolean;
  last_at: unknown;
  session?: unknown;
  title?: unknown;
  archived?: unknown;
};
export type Owner = Dict;

export function rankInferredOwner(
  chats: PyDict<ChatEntry>,
  latestByChat: PyDict<unknown[]>,
  sessionById: PyDict<unknown[]>,
): Owner | null {
  if (!chats.size) return null;
  for (const entry of chats.values()) {
    let latest: unknown = eq(entry.source, "portal") ? latestByChat.get(entry.chat) ?? null : null;
    if (latest === null) {
      let best: unknown[] | null = null;
      for (const s of entry.sessions) {
        if (!sessionById.has(s)) continue;
        const item = sessionById.at(s);
        if (best === null || compare(at(item, 3), ">", at(best, 3))) best = item;
      }
      latest = best ? best.slice(0, 3) : [iter(entry.sessions)[0], "", false];
    }
    const items = iter(latest);
    if (items.length !== 3) {
      throw new PyError("ValueError", items.length > 3 ? `too many values to unpack (expected 3, got ${items.length})` : `not enough values to unpack (expected 3, got ${items.length})`);
    }
    [entry.session, entry.title, entry.archived] = items;
  }
  const ranked = sorted(
    chats.values(),
    c => [c.created, !truthy(c.archived), contains(["portal", "desktop"], c.source), c.mentions, c.last_at],
    true,
  );
  const winner = ranked[0]!;
  return { session: winner.session, title: winner.title, source: winner.source, archived: winner.archived, explicit: false };
}

/** Resolve a stored chat ref (chat_id or legacy session_id) to its live session id using `meta` and `liveByChat`. */
function resolveChatRef(ref: unknown, meta: PyDict<unknown[]>, liveByChat?: PyDict<unknown>): unknown {
  if (!truthy(ref) || !liveByChat) return ref;
  const direct = liveByChat.get(ref);
  if (truthy(direct)) return direct;
  const entry = metaGet(meta, ref);
  const chatId = truthy(entry) ? at(entry, 2) : "";
  if (truthy(chatId)) {
    const live = liveByChat.get(chatId);
    if (truthy(live)) return live;
  }
  return ref;
}

/** Attach the owning chat's group primary (lead) session when one is configured. */
export function attachGroupLead(owner: unknown, meta: PyDict<unknown[]>, chatGroups: unknown, liveByChat?: PyDict<unknown>): unknown {
  if (!truthy(owner) || !eq(get(owner, "source"), "portal") || !truthy(chatGroups)) return owner;
  const sid = get(owner, "session");
  if (!truthy(sid)) return owner;
  const entry = metaGet(meta, sid);
  const chatId = truthy(entry) ? at(entry, 2) : "";
  const group = or(truthy(chatId) ? get(chatGroups, chatId) : null, () => get(chatGroups, sid));
  const rawLead = truthy(group) ? get(group, "lead_session") : null;
  if (!truthy(rawLead)) return owner;
  const lead = resolveChatRef(rawLead, meta, liveByChat);
  const leadEntry = metaGet(meta, lead);
  const out: Dict = {};
  for (const [k, v] of Object.entries(owner as Dict)) put(out, k, v);
  put(out, "group_name", or(get(group, "name"), ""));
  put(out, "lead_session", lead);
  put(out, "lead_title", truthy(leadEntry) ? at(leadEntry, 0) : "");
  put(out, "lead_archived", truthy(leadEntry) ? at(leadEntry, 1) : false);
  return out;
}

const metaGet = (meta: PyDict<unknown[]>, key: unknown) => meta.get(key) ?? null;

export type ViewOptions = {
  explicit_links?: unknown;
  inferred_owners?: unknown;
  session_titles?: unknown;
  chat_groups?: unknown;
  viewer?: unknown;
  readonly?: unknown;
  stale?: unknown;
  refreshing?: unknown;
  error?: unknown;
  /** time.time(), only read when the snapshot has no taken_at. */
  now?: () => number;
};

const unpack3 = (v: unknown): unknown[] => {
  const items = iter(v);
  if (items.length !== 3) {
    throw new PyError("ValueError", items.length > 3 ? `too many values to unpack (expected 3, got ${items.length})` : `not enough values to unpack (expected 3, got ${items.length})`);
  }
  return items;
};

/** Normalize a snapshot + explicit session links into the Portal PR API payload. */
export function assembleView(raw: unknown, opts: ViewOptions = {}): Dict {
  const now = opts.now ?? (() => Date.now() / 1000);
  const explicitLinks = opts.explicit_links ?? [];
  const inferredOwners = opts.inferred_owners ?? null;
  const chatGroups = opts.chat_groups ?? null;
  const me = or(or(opts.viewer ?? null, () => get(raw, "viewer")), "");
  const rawPrs = iter(or(get(raw, "prs"), []));
  const merged = iter(or(get(raw, "merged"), []));
  const meta = new PyDict<unknown[]>();
  const liveByChat = new PyDict<unknown>();
  const titles = or(opts.session_titles ?? null, {});
  for (const sid of iter(titles)) {
    const entry = at(titles, sid);
    const chatId = compare(len(entry), ">", 2) ? at(entry, 2) : "";
    meta.set(sid, [at(entry, 0), truthy(at(entry, 1)), chatId]);
    if (truthy(chatId) && !liveByChat.has(chatId)) liveByChat.set(chatId, sid);
  }

  const explicitByPr = new PyDict<unknown[]>();
  for (const link of sorted(iter(explicitLinks), item => or(get(item, "linked_at"), 0), true)) {
    const key = `${str(at(link, "repo"))}#${str(at(link, "number"))}`;
    explicitByPr.setdefault(key, []).push(link);
  }

  const [groups, rel] = buildStacks(rawPrs, merged);
  const usesPullfrog = new Set<string>();
  for (const p of rawPrs) {
    const flagged =
      iter(or(get(p, "reviews"), [])).some(r => isPullfrog(get(r, "author"))) ||
      iter(or(get(p, "checks"), [])).some(c => eq(lower(or(get(c, "name"), "")), "pullfrog"));
    if (flagged) usesPullfrog.add(hashKey(at(p, "repo"), "set element"));
  }

  const depthOf = new PyDict<number>();
  const groupOf = new PyDict<unknown>();
  for (const g of groups) for (const m of g.members) depthOf.set(m.key, m.depth);
  for (const g of groups) for (const m of g.members) groupOf.set(m.key, g.id);

  const items = new PyDict<Dict>();
  for (const pr of rawPrs) {
    const key = at(pr, "key");
    const relation = rel.at(key);
    const ev = evaluatePr(pr, relation, me, usesPullfrog.has(hashKey(at(pr, "repo"))));

    let owner: unknown = null;
    const exp = explicitByPr.get(key) ?? null;
    if (truthy(exp)) {
      const sid = resolveChatRef(at(at(exp, 0), "session"), meta, liveByChat);
      const [title, archived] = unpack3(metaGet(meta, sid) ?? ["", false, ""]);
      owner = { session: sid, title, source: "portal", archived, explicit: true };
    } else if (inferredOwners !== null && contains(inferredOwners, key)) {
      owner = at(inferredOwners, key);
    } else {
      const pre = get(or(get(pr, "link"), {}), "owner");
      if (truthy(pre) && truthy(get(pre, "session"))) {
        const sid = at(pre, "session");
        const dflt = [or(get(pre, "title"), ""), truthy(get(pre, "archived")), ""];
        const [title, archived] = unpack3(metaGet(meta, sid) ?? dflt);
        owner = { session: sid, title, source: or(get(pre, "source"), "portal"), archived, explicit: false };
      }
    }
    owner = attachGroupLead(owner, meta, chatGroups, liveByChat);

    const item: Dict = {
      key,
      repo: at(pr, "repo"),
      number: at(pr, "number"),
      title: at(pr, "title"),
      url: at(pr, "url"),
      author: at(pr, "author"),
      mine: eq(lower(or(get(pr, "author"), "")), lower(me)),
      draft: truthy(get(pr, "draft")),
      base: or(or(get(pr, "base"), () => get(pr, "trunk")), "main"),
      head: or(get(pr, "head"), ""),
      trunk: or(get(pr, "trunk"), "main"),
      updated_at: or(get(pr, "updated_at"), ""),
      status: ev.status,
      status_label: ev.label,
      tone: ev.tone,
      reason: ev.reason,
      checks: ev.ci,
      review: ev.review,
      owner,
      stack_id: groupOf.at(key),
      depth: depthOf.at(key),
      parent_key: relation.parent,
      child_keys: [...relation.children],
      merged_parent: relation.merged_parent,
      quick_actions: quickActionsFor(pr, ev, relation),
    };
    items.set(key, item);
  }

  for (const [key, links] of explicitByPr.entries()) {
    if (items.has(key)) continue;
    const link = links[0];
    const state = lower(or(get(link, "state"), "open"));
    const status = state === "merged" ? "merged" : "pending";
    const tone = state === "merged" ? "merged" : state === "closed" ? "muted" : "pending";
    const label = state === "merged" ? "merged" : state;
    const sid = resolveChatRef(at(link, "session"), meta, liveByChat);
    const [title, archived] = unpack3(metaGet(meta, sid) ?? ["", false, ""]);
    const mergedOwner = attachGroupLead({ session: sid, title, source: "portal", archived, explicit: true }, meta, chatGroups, liveByChat);
    items.set(key, {
      key,
      repo: at(link, "repo"),
      number: at(link, "number"),
      title: or(get(link, "title"), () => `${str(at(link, "repo"))}#${str(at(link, "number"))}`),
      url: at(link, "url"),
      author: me,
      mine: true,
      draft: false,
      base: or(get(link, "base"), "main"),
      head: or(get(link, "branch"), ""),
      trunk: or(get(link, "base"), "main"),
      updated_at: "",
      status,
      status_label: label,
      tone,
      reason: state === "merged" ? "merged" : "linked to this chat",
      checks: { state: "none", failing: [], pending: [], total: 0 },
      review: {
        uses_pullfrog: false,
        pullfrog: "none",
        pullfrog_running: false,
        pullfrog_approved_on_head: false,
        pullfrog_open_threads: 0,
        approved_by: [],
        changes_requested_by: [],
        unresolved_threads: 0,
      },
      owner: mergedOwner,
      stack_id: key,
      depth: 0,
      parent_key: null,
      child_keys: [],
      merged_parent: null,
      quick_actions: [],
    });
  }

  const nodeRef = (k: unknown): Dict => {
    const p = items.at(k);
    const owner = p.owner;
    const has = truthy(owner);
    const portal = has && eq(at(owner, "source"), "portal");
    return {
      key: p.key,
      number: p.number,
      repo: p.repo,
      title: p.title,
      url: p.url,
      status: p.status,
      status_label: p.status_label,
      tone: p.tone,
      depth: p.depth,
      session: portal ? at(owner, "session") : null,
      session_title: has ? at(owner, "title") : "",
      lead_session: has && eq(at(owner, "source"), "portal") ? get(owner, "lead_session") : null,
      lead_title: has ? or(get(owner, "lead_title"), "") : "",
      group_name: has ? or(get(owner, "group_name"), "") : "",
    };
  };

  const groupMembers = new PyDict<unknown[]>();
  for (const g of groups) groupMembers.set(g.id, g.members.map(m => m.key));
  for (const [key, p] of items.entries()) {
    const members = groupMembers.get(p.stack_id) ?? [key];
    p.stack = members.length > 1 || truthy(p.merged_parent) ? members.map(nodeRef) : [];
  }

  const bySession = new PyDict<unknown[]>();
  for (const [key, p] of items.entries()) {
    const owner = get(p, "owner");
    if (truthy(owner) && truthy(get(owner, "session")) && eq(get(owner, "source"), "portal")) {
      bySession.setdefault(at(owner, "session"), []).push(key);
    }
  }
  for (const [key, links] of explicitByPr.entries()) {
    for (const link of links) {
      const sid = resolveChatRef(at(link, "session"), meta, liveByChat);
      const list = bySession.setdefault(sid, []);
      if (!contains(list, key)) list.push(key);
    }
  }

  return {
    viewer: me,
    taken_at: or(get(raw, "taken_at"), () => now()),
    stale: opts.stale ?? false,
    refreshing: opts.refreshing ?? false,
    readonly: opts.readonly ?? false,
    window_days: toInt(or(get(raw, "window_days"), 0)),
    error: or(opts.error ?? null, () => at(or(get(raw, "errors"), () => [null]), 0)),
    prs: items.values(),
    stacks: groups.map(g => ({ id: g.id, kind: g.kind, repos: g.repos, members: g.members.map(m => ({ key: m.key, depth: m.depth })) })),
    by_session: toObject(bySession),
  };
}
