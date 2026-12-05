/**
 * The I/O half of portal/dashboard/portal/prs.py: read-only `gh` calls, read-only state.db reads, the
 * gzip snapshot cache, and PRService. Every outside effect is injectable (gh binary, clocks, sleep,
 * store, link lookup) so recorded data drives both this port and the Python original.
 */
import { Database, SQLiteError, constants } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { randomBytes } from "node:crypto";
import { inflateSync } from "node:zlib";
import {
  type Dict,
  DIGIT,
  PyDict,
  PyError,
  add,
  at,
  compare,
  contains,
  eq,
  get,
  hashKey,
  isDict,
  isInt,
  isStr,
  isdigit,
  iter,
  jsonDumps,
  jsonLoads,
  len,
  loads,
  lower,
  max2,
  normInt,
  put,
  removeprefix,
  repr,
  round2,
  sorted,
  split1,
  splitWs,
  splitlines,
  str,
  strip,
  toFloat,
  toInt,
  truthy,
  tupleKey,
  typeName,
} from "./py.ts";
import {
  type ChatEntry,
  INTERACTIVE_SOURCES,
  PRError,
  assembleView,
  checkReadOnly,
  indexEntry,
  isRateLimitError,
  mergeRateLimit,
  needsRehydrate,
  normalizePr,
  or,
  parseIsoTs,
  prUrlRe,
  rankInferredOwner,
} from "./logic.ts";

const PR_FIELDS = `
 id number title url isDraft updatedAt body
 baseRefName headRefName baseRefOid headRefOid baseRef{target{oid}}
 mergeable mergeStateStatus reviewDecision
 author{login}
 repository{nameWithOwner defaultBranchRef{name}}
 reviewRequests(first:6){nodes{requestedReviewer{... on User{login} ... on Team{slug}}}}
 commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:40){nodes{
   __typename
   ... on CheckRun{name conclusion status detailsUrl completedAt}
   ... on StatusContext{context state targetUrl}
 }}}}}}
 reviews(last:12){nodes{author{login} state submittedAt commit{oid} body}}
 reviewThreads(first:25){nodes{isResolved isOutdated
   comments(first:1){nodes{author{login}}}}}
 timelineItems(itemTypes:[BASE_REF_CHANGED_EVENT], last:2){nodes{
   ... on BaseRefChangedEvent{previousRefName currentRefName createdAt}}}
`;

const INDEX_FIELDS = `
 id number updatedAt isDraft headRefOid baseRefName
 baseRef{target{oid}}
 repository{nameWithOwner}
 commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}
`;

export const COMBINED_INDEX_QUERY =
  "query($qm:String!, $qr:String!){\n" +
  "  rateLimit { cost remaining limit resetAt }\n" +
  "  mine: search(query:$qm, type:ISSUE, first:100){\n" +
  "    pageInfo{hasNextPage endCursor}\n" +
  `    nodes{ ... on PullRequest { ${INDEX_FIELDS} } }\n` +
  "  }\n" +
  "  rev: search(query:$qr, type:ISSUE, first:100){\n" +
  "    pageInfo{hasNextPage endCursor}\n" +
  `    nodes{ ... on PullRequest { ${INDEX_FIELDS} } }\n` +
  "  }\n" +
  "}";

export const NODES_QUERY =
  "query($ids:[ID!]!){\n" + "  rateLimit { cost remaining limit resetAt }\n" + `  nodes(ids:$ids){ ... on PullRequest { ${PR_FIELDS} } }\n` + "}";

export const SEARCH_QUERY =
  "query($q:String!, $after:String){\n" +
  "  rateLimit { cost remaining limit resetAt }\n" +
  "  search(query:$q, type:ISSUE, first:20, after:$after){\n" +
  "    pageInfo{hasNextPage endCursor}\n" +
  `    nodes{ ... on PullRequest { ${PR_FIELDS} } }\n` +
  "  }\n" +
  "}";

export const MERGED_QUERY = `
query($owner:String!, $name:String!){
  rateLimit { cost remaining limit resetAt }
  repository(owner:$owner, name:$name){
    pullRequests(states:MERGED, last:30, orderBy:{field:UPDATED_AT, direction:ASC}){
      nodes{ number title url headRefName headRefOid baseRefName mergedAt
             mergeCommit{oid parents(first:2){totalCount}} }
    }
  }
}`;

export const VIEWER_QUERY = "query{ viewer{ login } }";

export const DEFAULT_WINDOW_DAYS = 30;
export const MERGED_CACHE_TTL_S = 900.0;
export const CONDITIONAL_MAX_AGE_S = 900.0;
export const LOW_RATE_LIMIT_THRESHOLD = 500;
export const ACTIVE_CI_TTL_S = 90.0;
export const DEFAULT_PR_TTL_S = 60.0;
export const WATCHED_SYNC_S = 120.0;
export const IDLE_SYNC_S = 600.0;
export const SYNC_TICK_S = 15.0;
export const LINK_RECHECK_S = 900.0;

// --- Running gh ---

/** Where `gh` lives and the wall clock, both swappable so tests can replay recorded GitHub data. */
export type GhDeps = { gh: string; now: () => number };
export const defaultGh = (): string => Bun.which("gh") ?? "/usr/bin/gh";
export const liveDeps = (): GhDeps => ({ gh: defaultGh(), now: () => Date.now() / 1000 });

/** bytes.decode("utf-8") with CPython's error message. */
export function decodeUtf8(b: Uint8Array): string {
  for (let i = 0; i < b.length; ) {
    const c = b[i]!;
    if (c < 0x80) { i++; continue; }
    let need = 0, lo = 0x80, hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c === 0xe0) { need = 2; lo = 0xa0; }
    else if (c >= 0xe1 && c <= 0xef) { need = 2; if (c === 0xed) hi = 0x9f; }
    else if (c === 0xf0) { need = 3; lo = 0x90; }
    else if (c >= 0xf1 && c <= 0xf3) need = 3;
    else if (c === 0xf4) { need = 3; hi = 0x8f; }
    else throw decodeErr(b, i, i, "invalid start byte");
    let k = 1;
    for (; k <= need; k++) {
      const n = b[i + k];
      const min = k === 1 ? lo : 0x80, max = k === 1 ? hi : 0xbf;
      if (n === undefined) throw decodeErr(b, i, i + k - 1, "unexpected end of data");
      if (n < min || n > max) throw decodeErr(b, i, i + k - 1, "invalid continuation byte");
    }
    i += need + 1;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(b);
}

function decodeErr(b: Uint8Array, start: number, end: number, reason: string) {
  const where = start === end ? `byte 0x${b[start]!.toString(16).padStart(2, "0")} in position ${start}` : `bytes in position ${start}-${end}`;
  return new PyError("UnicodeDecodeError", `'utf-8' codec can't decode ${where}: ${reason}`);
}

const universalNewlines = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

type RunResult = { returncode: number; stdout: string; stderr: string };

/** subprocess.run([gh, *args], capture_output=True, text=True, timeout=..., check=False). */
function runGh(deps: GhDeps, args: string[], timeoutS: number): RunResult {
  const argv = [deps.gh, ...args];
  if (argv.some(a => a.includes("\0"))) throw new PyError("ValueError", "embedded null byte");
  let out: ReturnType<typeof Bun.spawnSync>;
  try {
    out = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutS * 1000 });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") throw new PyError("FileNotFoundError", `[Errno 2] No such file or directory: ${repr(deps.gh)}`);
    if (code === "EACCES") throw new PyError("PermissionError", `[Errno 13] Permission denied: ${repr(deps.gh)}`);
    throw error;
  }
  if (out.exitedDueToTimeout) throw new PyError("TimeoutExpired", `Command ${repr(argv)} timed out after ${timeoutS} seconds`);
  const stdout = universalNewlines(decodeUtf8(out.stdout ?? new Uint8Array()));
  const stderr = universalNewlines(decodeUtf8(out.stderr ?? new Uint8Array()));
  return { returncode: out.exitCode ?? -1, stdout, stderr };
}

export function ghJson(deps: GhDeps, args: string[], timeout = 90): unknown {
  checkReadOnly(args);
  const out = runGh(deps, args, timeout);
  if (out.returncode !== 0) {
    throw new PRError(`gh ${args.slice(0, 2).join(" ")}: ${[...strip(out.stderr)].slice(-300).join("")}`);
  }
  return jsonLoads(out.stdout || "null");
}

/** Read-only REST conditional GET returning (http_status, etag); 304 costs 0 GitHub rate-limit points. */
export function ghRestConditional(deps: GhDeps, endpoint: string, etag: unknown = null, timeout = 20): [number | bigint, unknown] {
  const args = ["api", "-X", "GET", "-i", endpoint];
  if (truthy(etag)) args.push("-H", `If-None-Match: ${str(etag)}`);
  checkReadOnly(args);
  const rawOut = runGh(deps, args, timeout).stdout || "";
  const head = rawOut.includes("\r\n\r\n") ? split1(rawOut, "\r\n\r\n")[0]! : split1(rawOut, "\n\n")[0]!;
  const lines = splitlines(head);
  let status: number | bigint = 0;
  if (lines.length) {
    const parts = splitWs(lines[0]!);
    if (parts.length >= 2 && isdigit(parts[1]!)) status = toInt(parts[1]);
  }
  let newEtag = etag;
  for (const ln of lines.slice(1)) {
    if (ln.includes(":")) {
      const [k, v] = split1(ln, ":") as [string, string];
      if (lower(strip(k)) === "etag") {
        newEtag = strip(v);
        break;
      }
    }
  }
  return [status, newEtag];
}

export type Vars = Array<[string, unknown]>;

export function graphql(deps: GhDeps, query: string, variables: Vars = []): unknown {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of variables) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) args.push(isInt(item) ? "-F" : "-f", `${key}[]=${str(item)}`);
    } else {
      args.push(isInt(value) ? "-F" : "-f", `${key}=${str(value)}`);
    }
  }
  const body = ghJson(deps, args);
  if (truthy(get(body, "errors"))) throw new PRError(`graphql: ${str(get(at(at(body, "errors"), 0), "message"))}`);
  return at(body, "data");
}

/** _try: run fn, turning any Python-style failure into str(error)[:240]. */
function attempt<T>(fn: () => T): [T | null, string | null] {
  try {
    return [fn(), null];
  } catch (error) {
    return [null, [...errorText(error)].slice(0, 240).join("")];
  }
}
const errorText = (error: unknown) => (error instanceof Error ? error.message : str(error));

export function searchPrs(deps: GhDeps, query: string, source: unknown, limit = 80): Dict[] {
  const out: Dict[] = [];
  let cursor: unknown = null;
  while (out.length < limit) {
    const data = at(graphql(deps, SEARCH_QUERY, [["q", query], ["after", cursor]]), "search");
    for (const node of iter(or(get(data, "nodes"), []))) {
      if (truthy(node) && truthy(get(node, "number"))) out.push(normalizePr(node, source));
    }
    if (!truthy(at(at(data, "pageInfo"), "hasNextPage"))) break;
    cursor = at(at(data, "pageInfo"), "endCursor");
  }
  return out;
}

export function hydrateNodes(deps: GhDeps, entries: Dict[], batchSize = 20): [Dict[], string[], unknown] {
  if (!entries.length) return [[], [], null];
  const sourceById = new PyDict<unknown>();
  for (const e of entries) if (truthy(get(e, "node_id"))) sourceById.set(at(e, "node_id"), at(e, "source"));
  let batches: unknown[][] = [];
  for (let i = 0; i < entries.length; i += batchSize) {
    batches.push(entries.slice(i, i + batchSize).filter(e => truthy(get(e, "node_id"))).map(e => at(e, "node_id")));
  }
  batches = batches.filter(b => b.length);
  const out: Dict[] = [];
  const errors: string[] = [];
  let rateLimit: unknown = null;
  for (const [value, error] of batches.map(ids => attempt(() => graphql(deps, NODES_QUERY, [["ids", ids]])))) {
    if (error) {
      errors.push(`hydrate: ${error}`);
      continue;
    }
    rateLimit = mergeRateLimit(rateLimit, get(or(value, {}), "rateLimit"));
    for (const node of iter(or(get(or(value, {}), "nodes"), []))) {
      if (truthy(node) && truthy(get(node, "number")) && truthy(get(node, "repository"))) {
        const source = sourceById.get(or(get(node, "id"), "")) ?? "mine";
        out.push(normalizePr(node, source));
      }
    }
  }
  return [out, errors, rateLimit];
}

function unpack2(v: unknown): [unknown, unknown] {
  const items = iter(v);
  if (items.length !== 2) {
    throw new PyError("ValueError", items.length > 2 ? `too many values to unpack (expected 2, got ${items.length})` : `not enough values to unpack (expected 2, got ${items.length})`);
  }
  return [items[0], items[1]];
}

export function mergedPrs(deps: GhDeps, repo: unknown): [Dict[], unknown] {
  const [owner, name] = unpack2(split1(repo, "/"));
  const data = graphql(deps, MERGED_QUERY, [["owner", owner], ["name", name]]);
  const nodes = at(at(at(data, "repository"), "pullRequests"), "nodes");
  const items = iter(nodes).map(n => ({
    key: `${str(repo)}#${str(at(n, "number"))}`,
    repo,
    number: at(n, "number"),
    title: at(n, "title"),
    url: at(n, "url"),
    head: at(n, "headRefName"),
    head_oid: at(n, "headRefOid"),
    base: at(n, "baseRefName"),
    merged_at: at(n, "mergedAt"),
    merge_oid: get(or(get(n, "mergeCommit"), {}), "oid"),
    squash: eq(get(or(get(or(get(n, "mergeCommit"), {}), "parents"), {}), "totalCount"), 1),
  }));
  return [items, get(data, "rateLimit")];
}

/** Probe GitHub notifications + user events with If-None-Match; returns (both_304, updated_etags). */
export function checkActivityEtags(deps: GhDeps, viewer: unknown, prevEtags: unknown = null): [boolean, Dict] {
  const endpoints: Array<[string, string]> = [
    ["notifications", "notifications?per_page=1"],
    ["events", `users/${str(viewer)}/events?per_page=1`],
  ];
  const prev = isDict(prevEtags) ? prevEtags : {};
  const hadAll = endpoints.every(([k]) => truthy(get(prev, k)));
  const updated: Dict = {};
  const statuses: Dict = {};
  for (const [key, ep] of endpoints) {
    const [value, error] = attempt(() => ghRestConditional(deps, ep, get(prev, key)));
    if (error || value === null) {
      if (truthy(get(prev, key))) put(updated, key, at(prev, key));
      put(statuses, key, 0);
      continue;
    }
    const [status, newEtag] = value;
    put(statuses, key, status);
    if (truthy(newEtag)) put(updated, key, newEtag);
  }
  const unchanged = hadAll && endpoints.every(([k]) => eq(get(statuses, k), 304));
  return [unchanged, updated];
}


/** Collect a fresh read-only GitHub snapshot via 304 gate + 30-day delta index + nodes(ids) hydration. */
export function collectLive(deps: GhDeps, viewer: unknown = null, opts: { previous?: unknown; allowConditional?: boolean } = {}): Dict {
  const previous = opts.previous ?? null;
  const allowConditional = opts.allowConditional ?? false;
  const started = deps.now();
  const me = or(viewer, () => at(at(graphql(deps, VIEWER_QUERY), "viewer"), "login"));
  const windowDays = DEFAULT_WINDOW_DAYS;
  const prevOr = or(previous, {});

  const prevEtags = isDict(previous) ? get(prevOr, "etags") : null;
  let etags: Dict = isDict(prevEtags) ? { ...prevEtags } : {};
  let etagsProbed = false;
  const hasPendingCi = iter(or(get(prevOr, "prs"), [])).some(pr => iter(or(get(pr, "checks"), [])).some(c => eq(get(c, "state"), "pending")));
  const prevIndexedAt = toFloat(or(or(get(prevOr, "indexed_at"), () => get(prevOr, "taken_at")), 0.0));
  const prevWindowDays = truthy(previous) ? toInt(or(get(prevOr, "window_days"), 0)) : -1;
  if (
    allowConditional &&
    previous !== null &&
    eq(prevWindowDays, windowDays) &&
    !hasPendingCi &&
    started - prevIndexedAt < CONDITIONAL_MAX_AGE_S &&
    truthy(get(etags, "notifications")) &&
    truthy(get(etags, "events"))
  ) {
    let unchanged: boolean;
    [unchanged, etags] = checkActivityEtags(deps, me, etags);
    etagsProbed = true;
    if (unchanged) {
      const out: Dict = {};
      for (const [k, v] of Object.entries(previous as Dict)) put(out, k, v);
      put(out, "taken_at", deps.now());
      put(out, "took_s", round2(deps.now() - started));
      put(out, "etags", etags);
      put(out, "skipped_304", true);
      put(out, "hydrated", 0);
      put(out, "reused", len(or(get(out, "prs"), [])));
      const prevRl = get(out, "rate_limit");
      if (isDict(prevRl)) put(out, "rate_limit", { ...prevRl, points_used: 0 });
      return out;
    }
  }

  let dateClause = "";
  if (windowDays > 0) {
    const cutoff = new Date((deps.now() - windowDays * 86400) * 1000).toISOString().slice(0, 10);
    dateClause = ` updated:>=${cutoff}`;
  }
  const qMine = `is:pr is:open author:${str(me)} archived:false${dateClause} sort:updated-desc`;
  const qRev = `is:pr is:open review-requested:${str(me)} archived:false${dateClause} sort:updated-desc`;

  const errors: string[] = [];
  let rateLimit: unknown = null;
  const idxData = graphql(deps, COMBINED_INDEX_QUERY, [["qm", qMine], ["qr", qRev]]);
  rateLimit = mergeRateLimit(rateLimit, get(idxData, "rateLimit"));

  const indexed = new PyDict<Dict>();
  for (const [bucket, source] of [["mine", "mine"], ["rev", "review_requested"]]) {
    for (const node of iter(or(get(or(get(idxData, bucket!), {}), "nodes"), []))) {
      const entry = indexEntry(node, source);
      if (entry) indexed.setdefault(entry.key, entry);
    }
  }

  const prevByKey = new PyDict<unknown>();
  for (const p of iter(or(get(prevOr, "prs"), []))) prevByKey.set(at(p, "key"), p);
  const prs = new PyDict<Dict>();
  const toHydrate: Dict[] = [];
  for (const [key, entry] of indexed.entries()) {
    const prev = prevByKey.get(key);
    if (prev !== undefined && prev !== null && !needsRehydrate(prev, entry, started)) {
      const reused: Dict = {};
      for (const [k, v] of Object.entries(prev as Dict)) put(reused, k, v);
      reused.source = entry.source;
      if (truthy(entry.base_oid)) reused.base_oid = entry.base_oid;
      prs.set(key, reused);
    } else {
      toHydrate.push(entry);
    }
  }

  const reusedCount = prs.size;
  const [hydratedList, hydrateErrors, hydrateRl] = hydrateNodes(deps, toHydrate);
  errors.push(...hydrateErrors);
  rateLimit = mergeRateLimit(rateLimit, hydrateRl);
  for (const pr of hydratedList) {
    const entry = indexed.get(pr.key);
    if (entry) pr.index_rollup_state = entry.rollup_state;
    prs.set(pr.key, pr);
  }
  for (const entry of toHydrate) {
    if (!prs.has(entry.key) && prevByKey.has(entry.key)) prs.set(entry.key, prevByKey.at(entry.key) as Dict);
  }

  const hydratedRepos = new Set(hydratedList.map(p => hashKey(p.repo, "set element")));
  const stackRepoSet = new PyDict<unknown>();
  for (const p of prs.values()) {
    const stacked =
      (truthy(get(p, "base")) && truthy(get(p, "trunk")) && !eq(at(p, "base"), at(p, "trunk"))) ||
      iter(or(get(p, "base_changes"), [])).some(c => truthy(get(c, "from")) && !eq(at(c, "from"), get(p, "trunk")));
    if (stacked) {
      hashKey(p.repo, "set element");
      stackRepoSet.setdefault(p.repo, p.repo);
    }
  }
  const stackRepos = sorted(stackRepoSet.keys());

  const prevMerged = iter(or(get(prevOr, "merged"), []));
  const prevMergedAt = toFloat(or(or(get(prevOr, "merged_at"), () => get(prevOr, "taken_at")), 0.0));
  const prevMergedRepos = new Set(iter(or(get(prevOr, "merged_repos"), [])).map(r => hashKey(r, "set element")));
  const mergedFresh = truthy(previous) && started - prevMergedAt < MERGED_CACHE_TTL_S;

  const reposToFetch = stackRepos.filter(r => !mergedFresh || !prevMergedRepos.has(hashKey(r)) || hydratedRepos.has(hashKey(r)));
  const mergedByRepo = new PyDict<unknown[]>();
  if (mergedFresh) {
    for (const item of prevMerged) {
      if (contains(stackRepos, get(item, "repo")) && !contains(reposToFetch, get(item, "repo"))) {
        mergedByRepo.setdefault(at(item, "repo"), []).push(item);
      }
    }
  }
  for (const repo of reposToFetch) {
    const [value, error] = attempt(() => mergedPrs(deps, repo));
    if (error) {
      errors.push(`merged ${str(repo)}: ${error}`);
      mergedByRepo.set(repo, prevMerged.filter(m => eq(get(m, "repo"), repo)));
    } else if (value !== null) {
      const [items, mRl] = value;
      mergedByRepo.set(repo, items);
      rateLimit = mergeRateLimit(rateLimit, mRl);
    }
  }

  if (!etagsProbed && (!truthy(get(etags, "notifications")) || !truthy(get(etags, "events")) || hydratedList.length)) {
    etags = checkActivityEtags(deps, me, etags)[1];
  }

  const merged = stackRepos.flatMap(repo => mergedByRepo.get(repo) ?? []);
  const nowTs = deps.now();
  return {
    viewer: me,
    taken_at: nowTs,
    indexed_at: nowTs,
    took_s: round2(nowTs - started),
    window_days: windowDays,
    prs: sorted(prs.values(), p => [p.repo, p.number]),
    merged,
    merged_at: reposToFetch.length ? nowTs : prevMergedAt,
    merged_repos: stackRepos,
    etags,
    skipped_304: false,
    hydrated: hydratedList.length,
    reused: reusedCount,
    rate_limit: rateLimit,
    errors,
  };
}

/** Current state ("open", "merged" or "closed") of specific PRs, one GraphQL call per 50. */
export function lookupPrStates(deps: GhDeps, refs: unknown[]): Dict {
  const out = new PyDict<unknown>();
  for (let start = 0; start < refs.length; start += 50) {
    const chunk = refs.slice(start, start + 50);
    const fields: string[] = [];
    chunk.forEach((ref, i) => {
      const [repo, number] = unpack2(ref);
      const [owner, name] = unpack2(split1(repo, "/"));
      fields.push(`p${i}: repository(owner:${jsonDumps(owner, false)}, name:${jsonDumps(name, false)}){ pullRequest(number:${str(toInt(number))}){ state } }`);
    });
    const data = graphql(deps, "query{ " + fields.join(" ") + " }");
    chunk.forEach((ref, i) => {
      const [repo, number] = unpack2(ref);
      const state = lower(str(or(get(or(get(or(get(data, `p${i}`), {}), "pullRequest"), {}), "state"), "")));
      if (state) out.set(`${str(repo)}#${str(number)}`, state);
    });
  }
  return Object.fromEntries(out.entries().map(([k, v]) => [k as string, v]));
}

// --- state.db (strictly ?mode=ro) ---

/** Path(str(x)) as Python's PurePosixPath renders it. */
export function posixPath(p: string): string {
  if (!p) return ".";
  const lead = p.startsWith("//") && !p.startsWith("///") ? "//" : p.startsWith("/") ? "/" : "";
  const parts = p.split("/").filter(s => s && s !== ".");
  return lead + parts.join("/") || (lead || ".");
}

export function isFile(path: string | null): boolean {
  if (!path) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function connectRo(path: string): Database {
  return new Database(`file:${path}?mode=ro`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
}

/** Rows with Python's sqlite3 value types (ints beyond 2^53 as bigint, BLOBs as bytes). */
function rows(con: Database, sql: string, params: unknown[] = []): Dict[] {
  const stmt = con.query(sql).safeIntegers(true);
  return (stmt.all(...(params as never[])) as Dict[]).map(r => {
    const out: Dict = {};
    for (const [k, v] of Object.entries(r)) put(out, k, typeof v === "bigint" ? normInt(v) : v);
    return out;
  });
}

const isSqliteError = (error: unknown) => error instanceof SQLiteError || (error instanceof Error && /^(SQLITE_|file is not a database|no such|database disk image)/.test(`${(error as { code?: string }).code ?? ""}${error.message}`));

function createdByCall(con: Database, sid: unknown, toolCallId: unknown): boolean {
  const found = rows(con, "SELECT tool_calls FROM messages WHERE session_id = ? AND role = 'assistant' AND tool_calls LIKE ? LIMIT 1", [sid, `%${str(toolCallId)}%`]);
  if (!found.length) return false;
  const raw = found[0]!.tool_calls;
  let calls: unknown;
  try {
    calls = loads(raw);
  } catch (error) {
    if (error instanceof PyError && ["TypeError", "ValueError", "JSONDecodeError", "UnicodeDecodeError"].includes(error.type)) {
      return contains(or(raw, ""), "gh pr create");
    }
    throw error;
  }
  for (const c of Array.isArray(calls) ? calls : []) {
    if (eq(get(c, "id"), toolCallId) || eq(get(c, "call_id"), toolCallId)) return contains(jsonDumps(get(c, "function", c), false), "gh pr create");
  }
  return false;
}

const escapeRe = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** Infer owning Portal/interactive chat for each PR from state.db (?mode=ro) via batched messages_fts. */
export function inferPrOwners(prs: unknown[], stateDb: string | null): Dict {
  if (!isFile(stateDb) || !prs.length) return {};
  const out = new PyDict<unknown>();
  for (const pr of prs) out.set(at(pr, "key"), null);
  const sourceParams = [...INTERACTIVE_SOURCES].sort();
  const placeholders = INTERACTIVE_SOURCES.map(() => "?").join(",");
  const ftsSql =
    "SELECT m.role, m.content, m.tool_calls, m.tool_call_id, m.timestamp, " +
    "s.id AS sid, s.source, s.chat_id " +
    "FROM messages_fts f JOIN messages m ON m.id = f.rowid " +
    `JOIN sessions s ON s.id = m.session_id WHERE messages_fts MATCH ? AND s.source IN (${placeholders})`;
  const con = connectRo(stateDb!);
  try {
    const latestByChat = new PyDict<unknown[]>();
    const sessionById = new PyDict<unknown[]>();
    try {
      const cols = new Set(rows(con, "PRAGMA table_info(sessions)").map(r => String(r.name ?? "")));
      const order = cols.has("ended_at") ? "ORDER BY (ended_at IS NOT NULL), ts DESC" : "ORDER BY ts DESC";
      for (const srow of rows(con, `SELECT id, chat_id, title, archived, COALESCE(last_activity_at, started_at, 0) AS ts FROM sessions ${order}`)) {
        const sid = srow.id;
        const info = [sid, or(srow.title, ""), truthy(srow.archived)];
        sessionById.set(sid, [...info, toFloat(or(srow.ts, 0))]);
        const cid = srow.chat_id;
        if (truthy(cid) && !latestByChat.has(cid)) latestByChat.set(cid, info);
      }
    } catch (error) {
      if (!isSqliteError(error)) throw error;
    }

    const digit = `[${DIGIT}]`;
    const matchers: Array<[unknown, string, RegExp]> = prs.map(pr => {
      const url = or(get(pr, "url"), () => `https://github.com/${str(at(pr, "repo"))}/pull/${str(at(pr, "number"))}`);
      const phrase = removeprefix(url, "https://");
      return [at(pr, "key"), phrase, new RegExp(`${escapeRe(phrase)}(?!${digit})`, "v")];
    });

    const chatsByPr = new PyDict<PyDict<ChatEntry>>();
    const createdCache = new Map<string, boolean>();
    const search = (re: RegExp, text: unknown) => {
      if (typeof text !== "string") {
        if (text instanceof Uint8Array) throw new PyError("TypeError", "cannot use a string pattern on a bytes-like object");
        throw new PyError("TypeError", `expected string or bytes-like object, got '${typeName(text)}'`);
      }
      return re.test(text);
    };
    const processRows = (found: Dict[], chunk: typeof matchers) => {
      for (const row of found) {
        const content = or(row.content, "");
        const toolCalls = or(row.tool_calls, "");
        const combined = add(content, toolCalls);
        const matchedKeys = chunk.filter(([, phrase, exact]) => contains(combined, phrase) && search(exact, combined)).map(([key]) => key);
        if (!matchedKeys.length) continue;
        let isCreated = false;
        if (eq(row.role, "tool") && truthy(row.tool_call_id)) {
          const ckey = tupleKey([row.sid, row.tool_call_id]);
          if (!createdCache.has(ckey)) createdCache.set(ckey, createdByCall(con, row.sid, row.tool_call_id));
          isCreated = createdCache.get(ckey)!;
        }
        if (!isCreated) {
          if (typeof content !== "string") search(prUrlRe(), content);
          const distinct = new Set([...(content as string).matchAll(prUrlRe("g"))].map(m => tupleKey([m[1], m[2]], "set element")));
          if (eq(row.role, "tool") && distinct.size > 2) continue;
          if (!eq(row.role, "tool") && distinct.size > 4) continue;
        }
        const chatKey = eq(row.source, "portal") && truthy(row.chat_id) ? row.chat_id : row.sid;
        for (const prKey of matchedKeys) {
          const prChats = chatsByPr.setdefault(prKey, new PyDict<ChatEntry>());
          const entry = prChats.setdefault(chatKey, { chat: chatKey, source: row.source, sessions: [], mentions: 0, created: false, last_at: or(row.timestamp, 0) });
          if (!contains(entry.sessions, row.sid)) {
            hashKey(row.sid, "set element");
            entry.sessions.push(row.sid);
          }
          entry.mentions += 1;
          entry.last_at = max2(entry.last_at, or(row.timestamp, 0));
          if (isCreated) entry.created = true;
        }
      }
    };

    for (let i = 0; i < matchers.length; i += 40) {
      const chunk = matchers.slice(i, i + 40);
      const query = chunk.map(([, phrase]) => `"${phrase}"`).join(" OR ");
      let found: Dict[];
      try {
        found = rows(con, ftsSql, [query, ...sourceParams]);
      } catch (error) {
        if (!isSqliteError(error)) throw error;
        for (const item of chunk) {
          let one: Dict[];
          try {
            one = rows(con, ftsSql, [`"${item[1]}"`, ...sourceParams]);
          } catch (inner) {
            if (!isSqliteError(inner)) throw inner;
            continue;
          }
          processRows(one, [item]);
        }
        continue;
      }
      processRows(found, chunk);
    }

    for (const [prKey, prChats] of chatsByPr.entries()) out.set(prKey, rankInferredOwner(prChats, latestByChat, sessionById));
  } finally {
    con.close();
  }
  return Object.fromEntries(out.entries().map(([k, v]) => [str(k), v]));
}

/** Read the latest snapshot from a shepherd.db cache, strictly ?mode=ro. */
export function loadSeedSnapshot(seedDb: string | null, warn: (msg: string) => void = console.warn): Dict | null {
  if (!seedDb || !isFile(seedDb)) return null;
  try {
    const con = connectRo(seedDb);
    let found: Dict[];
    try {
      found = rows(con, "SELECT view FROM snapshots ORDER BY id DESC LIMIT 1");
    } finally {
      con.close();
    }
    if (!found.length) return null;
    const view = found[0]!.view;
    if (!(view instanceof Uint8Array)) throw new PyError("TypeError", `a bytes-like object is required, not '${typeName(view)}'`);
    const data = loads(new Uint8Array(inflateSync(view)));
    return isDict(data) && Array.isArray(data.prs) ? data : null;
  } catch (error) {
    warn(`prs: could not read seed snapshot ${seedDb}: ${errorText(error)}`);
    return null;
  }
}

/** Map session id -> (title, archived, chat_id) from state.db (?mode=ro) for links and group lookup. */
export function sessionMeta(stateDb: string | null): Dict {
  if (!stateDb || !isFile(stateDb)) return {};
  let con: Database | null = null;
  try {
    con = connectRo(stateDb);
    const cols = new Set(rows(con, "PRAGMA table_info(sessions)").map(r => String(r.name ?? "")));
    const order = cols.has("ended_at") ? "ORDER BY (ended_at IS NOT NULL), COALESCE(last_activity_at, started_at) DESC" : "ORDER BY COALESCE(last_activity_at, started_at) DESC";
    const found = rows(
      con,
      `SELECT id, title, archived, chat_id FROM sessions WHERE source = 'portal' ${order} LIMIT 4000`,
    );
    const out = new PyDict<unknown[]>();
    for (const r of found) out.set(r.id, [or(r.title, ""), truthy(r.archived), or(r.chat_id, "")]);
    return Object.fromEntries(out.entries().map(([k, v]) => [str(k), v]));
  } catch (error) {
    if (isSqliteError(error)) return {};
    throw error;
  } finally {
    con?.close();
  }
}

// --- Disk cache (gzip JSON, the same shape Python writes) ---

export type CacheEntry = [Dict, Dict | null, string | null];

/** Read a persisted gzipped PR snapshot cache from disk. */
export function loadDiskCache(cachePath: string | null, warn: (msg: string) => void = console.warn): CacheEntry | null {
  if (!cachePath || !isFile(cachePath)) return null;
  try {
    const text = universalNewlines(decodeUtf8(Bun.gunzipSync(readFileSync(cachePath))));
    const payload = jsonLoads(text);
    const raw = isDict(payload) ? get(payload, "raw") : null;
    if (!isDict(raw) || !Array.isArray(get(raw, "prs"))) return null;
    const inferred = get(payload, "inferred");
    const stateDb = get(payload, "state_db");
    return [raw, isDict(inferred) ? inferred : null, isStr(stateDb) ? stateDb : null];
  } catch (error) {
    warn(`prs: could not read disk cache ${cachePath}: ${errorText(error)}`);
    return null;
  }
}

/** Atomically write the latest PR snapshot + inferred owners to a gzipped cache file. */
export function saveDiskCache(cachePath: string, raw: unknown, inferred: unknown, stateDb: string | null = null, warn: (msg: string) => void = console.warn): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const tmp = joinPath(dirname(cachePath), `.prs-cache-${randomBytes(6).toString("hex")}.tmp`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      chmodSync(tmp, 0o600);
      const payload = { raw, inferred, state_db: stateDb ? stateDb : null };
      writeSync(fd, Bun.gzipSync(new TextEncoder().encode(jsonDumps(payload)), { level: 5 }));
      closeSync(fd);
      renameSync(tmp, cachePath);
    } catch (error) {
      try { closeSync(fd); } catch { /* already closed */ }
      try { unlinkSync(tmp); } catch { /* already gone */ }
      throw error;
    }
  } catch (error) {
    warn(`prs: could not write disk cache ${cachePath}: ${errorText(error)}`);
  }
}

// --- PRService ---

/** The store calls PRService makes; the store port owns the SQL behind them. */
export interface PRStore {
  session_prs(session?: string): unknown[] | Promise<unknown[]>;
  set_session_pr_state(repo: unknown, number: number | bigint, state: unknown): unknown;
  chat_groups(): unknown;
}

export type Collector = (viewer: unknown) => unknown;

export type PRServiceOptions = {
  home?: string | null | (() => string | null);
  viewer?: string | null;
  seedDb?: string | null;
  cachePath?: string | null;
  ttl?: number;
  readonly?: boolean;
  /** A custom collector replaces collect_live and gets only the viewer. */
  collector?: Collector;
  /** gh binary and wall clock for the built-in collect_live / lookup_pr_states. */
  gh?: GhDeps;
  linkLookup?: (refs: Array<[unknown, number | bigint]>) => unknown;
  onUpdate?: () => unknown;
  /** Monotonic clock (time.monotonic). */
  clock?: () => number;
  /** Wall clock (time.time). */
  now?: () => number;
  sleep?: (seconds: number) => Promise<void>;
  warn?: (msg: string) => void;
};

type Raw = Dict;
/** A task created with asyncio.ensure_future first runs on a later loop turn, not inside its creator. */
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Caches read-only GitHub PR snapshots with disk persistence, delta refresh, and rate-limit backoff. */
export class PRService {
  readonly viewer: string | null;
  readonly seedDb: string | null;
  readonly cachePath: string | null;
  readonly ttl: number;
  readonly readonly: boolean;
  private readonly gh: GhDeps;
  private readonly collector: Collector | null;
  private readonly linkLookup: (refs: Array<[unknown, number | bigint]>) => unknown;
  private readonly onUpdate: (() => unknown) | null;
  private readonly clock: () => number;
  private readonly now: () => number;
  private readonly sleep: (seconds: number) => Promise<void>;
  private readonly warn: (msg: string) => void;
  private raw: Raw | null = null;
  private inferred: Dict | null = null;
  private inferredDb: string | null = null;
  private inferredMtime: number | null = null;
  private at = 0;
  private running: { promise: Promise<void>; done: boolean } | null = null;
  private lastError: string | null = null;
  private diskLoaded = false;
  private rateLimitStrikes = 0;
  private backoffUntil = 0;
  private triedAt = -Infinity;
  private readonly linkChecked = new Map<string, number>();

  constructor(readonly store: PRStore, private readonly homeSource: PRServiceOptions["home"] = null, opts: Omit<PRServiceOptions, "home"> = {}) {
    this.viewer = opts.viewer ?? null;
    this.seedDb = opts.seedDb ? posixPath(opts.seedDb) : null;
    this.cachePath = opts.cachePath ? posixPath(opts.cachePath) : null;
    this.ttl = opts.ttl ?? DEFAULT_PR_TTL_S;
    this.readonly = opts.readonly ?? false;
    this.clock = opts.clock ?? (() => performance.now() / 1000);
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.gh = opts.gh ?? { gh: defaultGh(), now: this.now };
    this.collector = opts.collector ?? null;
    this.linkLookup = opts.linkLookup ?? (refs => lookupPrStates(this.gh, refs));
    this.onUpdate = opts.onUpdate ?? null;
    this.sleep = opts.sleep ?? (s => new Promise(resolve => setTimeout(resolve, s * 1000)));
    this.warn = opts.warn ?? console.warn;
  }

  get home(): string | null {
    const raw = typeof this.homeSource === "function" ? this.homeSource() : this.homeSource;
    return raw !== null && raw !== undefined ? posixPath(str(raw)) : null;
  }

  private stateDb(): string | null {
    const h = this.home;
    return h ? posixPath(`${h}/state.db`) : null;
  }

  invalidateHome(): void {
    this.inferred = null;
    this.inferredDb = null;
    this.inferredMtime = null;
  }

  private effectiveTtl(now: number, base: number | null = null): number {
    const ttl = base === null ? this.ttl : base;
    if (this.backoffUntil > now) return Math.max(ttl, this.backoffUntil - this.at);
    const rl = get(or(this.raw, {}), "rate_limit");
    const remaining = isDict(rl) ? get(rl, "remaining") : null;
    if (isInt(remaining) && compare(remaining, "<", LOW_RATE_LIMIT_THRESHOLD)) {
      const resetTs = isDict(rl) ? parseIsoTs(get(rl, "resetAt")) : 0;
      const untilReset = resetTs ? Math.max(0, resetTs - this.now()) : 900.0;
      return Math.max(ttl, Math.min(untilReset + 15.0, 3600.0));
    }
    const hasPendingCi = iter(or(get(or(this.raw, {}), "prs"), [])).some(pr => iter(or(get(pr, "checks"), [])).some(c => eq(get(c, "state"), "pending")));
    if (hasPendingCi && (remaining === null || compare(remaining, ">=", 1000))) return Math.min(ttl, ACTIVE_CI_TTL_S);
    return ttl;
  }

  private noteRateLimitError(errorText_: string | null): void {
    if (isRateLimitError(errorText_)) {
      this.rateLimitStrikes = Math.min(this.rateLimitStrikes + 1, 4);
      const wait = Math.min(300.0 * 2 ** (this.rateLimitStrikes - 1), 1800.0);
      this.backoffUntil = this.clock() + wait;
      this.warn(`prs: GitHub rate limit hit; backing off background refresh for ${wait.toFixed(0)}s`);
    }
  }

  private isRefreshing(): boolean {
    return this.running !== null && !this.running.done;
  }

  private startCollect(manual = false): Promise<void> {
    if (this.running === null || this.running.done) {
      const run = { promise: Promise.resolve(), done: false };
      run.promise = this.collect(manual).then(
        () => {
          run.done = true;
          if (this.running === run) this.running = null;
        },
        (error: unknown) => {
          run.done = true;
          if (this.running === run) this.running = null;
          this.lastError = errorText(error);
          this.noteRateLimitError(this.lastError);
          this.warn(`prs: background refresh failed: ${this.lastError}`);
          throw error;
        },
      );
      run.promise.catch(() => {});
      this.running = run;
    }
    return this.running.promise;
  }

  /** Resolves once no refresh is in flight. */
  async idle(): Promise<void> {
    while (this.running && !this.running.done) await this.running.promise.catch(() => {});
  }

  private async hydrateFromDisk(): Promise<boolean> {
    if (this.diskLoaded || this.raw !== null) return this.raw !== null;
    this.diskLoaded = true;
    if (this.cachePath !== null) {
      const cached = loadDiskCache(this.cachePath, this.warn);
      if (cached !== null) {
        const [raw, inferred, cachedDb] = cached;
        this.raw = raw;
        const stateDb = this.stateDb();
        if (inferred !== null && (cachedDb === null || (stateDb && cachedDb === stateDb))) {
          this.inferred = inferred;
          this.inferredDb = stateDb;
        } else {
          this.inferred = null;
          this.inferredDb = null;
        }
        const age = Math.max(0, this.now() - toFloat(or(get(raw, "taken_at"), 0)));
        this.at = this.clock() - age;
        this.lastError = null;
        return true;
      }
    }
    if (this.seedDb !== null) {
      const seed = loadSeedSnapshot(this.seedDb, this.warn);
      if (seed !== null) {
        this.raw = seed;
        this.inferred = null;
        this.inferredDb = null;
        this.at = this.clock();
        this.lastError = null;
        return true;
      }
    }
    return false;
  }

  /** Keep the snapshot fresh: every WATCHED_SYNC_S while `watched()`, every IDLE_SYNC_S otherwise. */
  async run(watched: () => boolean = () => true): Promise<never> {
    await this.hydrateFromDisk();
    for (;;) {
      const now = this.clock();
      const every = this.effectiveTtl(now, watched() ? WATCHED_SYNC_S : IDLE_SYNC_S);
      if (this.raw === null || now - Math.max(this.at, this.triedAt) >= every) {
        this.triedAt = now;
        try {
          await this.startCollect();
        } catch {
          // already logged; the next try waits a full interval
        }
      }
      await this.sleep(SYNC_TICK_S);
    }
  }

  private async settleLinks(raw: Raw): Promise<void> {
    const openKeys = new Set(iter(or(get(raw, "prs"), [])).map(p => hashKey(at(p, "key"), "set element")));
    const now = this.clock();
    const due = new PyDict<[unknown, number | bigint]>();
    for (const link of iter(await this.store.session_prs())) {
      const key = `${str(at(link, "repo"))}#${str(at(link, "number"))}`;
      if (!eq(get(link, "state"), "open") || openKeys.has(hashKey(key)) || due.has(key)) continue;
      const checked = this.linkChecked.get(key);
      if (checked !== undefined && now - checked < LINK_RECHECK_S) continue;
      due.set(key, [at(link, "repo"), toInt(at(link, "number"))]);
    }
    if (!due.size) return;
    for (const key of due.keys()) this.linkChecked.set(key as string, now);
    let states: unknown;
    try {
      states = await this.linkLookup(due.values());
    } catch (error) {
      this.warn(`prs: could not look up linked PRs: ${errorText(error)}`);
      return;
    }
    if (!isDict(states)) throw new PyError("AttributeError", `'${typeName(states)}' object has no attribute 'items'`);
    for (const [key, state] of Object.entries(states)) {
      if (contains(["merged", "closed"], state) && due.has(key)) {
        const [repo, number] = due.at(key);
        await this.store.set_session_pr_state(repo, number, state);
      }
    }
  }

  async snapshot(opts: { refresh?: boolean; passive?: boolean } = {}): Promise<Dict> {
    const [raw, stale, refreshing, error] = await this.loadRaw(opts.refresh ?? false, opts.passive ?? false);
    const stateDb = this.stateDb();
    if (stateDb !== this.inferredDb) {
      this.inferred = stateDb && isFile(stateDb) ? inferPrOwners(iter(or(get(raw, "prs"), [])), stateDb) : null;
      this.inferredDb = stateDb;
    }
    const explicit = await this.store.session_prs();
    const chatGroups = await this.store.chat_groups();
    const meta = sessionMeta(stateDb);
    return assembleView(raw, {
      explicit_links: explicit,
      inferred_owners: this.inferred,
      session_titles: meta,
      chat_groups: chatGroups,
      viewer: or(this.viewer, () => get(raw, "viewer")),
      readonly: this.readonly,
      stale,
      refreshing,
      error,
      now: this.now,
    });
  }

  async forSession(session: string, opts: { refresh?: boolean; passive?: boolean } = {}): Promise<Dict[]> {
    const view = await this.snapshot(opts);
    const keys = or(get(view.by_session, session), []);
    const byKey = new PyDict<Dict>();
    for (const p of view.prs as Dict[]) byKey.set(p.key, p);
    return iter(keys).filter(k => byKey.has(k)).map(k => byKey.at(k));
  }

  private emptyRaw(): Raw {
    return { viewer: this.viewer || "", taken_at: this.now(), prs: [], merged: [] };
  }

  private async loadRaw(refresh: boolean, passive: boolean): Promise<[Raw, boolean, boolean, string | null]> {
    if (!refresh && this.raw === null) await this.hydrateFromDisk();
    if (passive && !refresh) {
      if (this.raw !== null) return [this.raw, false, this.isRefreshing(), this.lastError];
      return [this.emptyRaw(), true, this.isRefreshing(), this.lastError];
    }
    const now = this.clock();
    if (!refresh && this.raw !== null) {
      if (now - this.at < this.effectiveTtl(now)) return [this.raw, false, this.isRefreshing(), this.lastError];
      void this.startCollect(false);
      return [this.raw, true, true, this.lastError];
    }
    const run = this.startCollect(refresh);
    try {
      await run;
    } catch (error) {
      this.lastError = errorText(error);
      this.noteRateLimitError(this.lastError);
      if (this.raw !== null) return [this.raw, true, false, this.lastError];
      return [this.emptyRaw(), true, false, this.lastError];
    }
    return [this.raw ?? this.emptyRaw(), false, false, this.lastError];
  }

  private async collect(manual: boolean): Promise<void> {
    await tick();
    const viewer = or(or(this.viewer, () => (truthy(this.raw) ? get(this.raw, "viewer") : null)), null);
    const raw = (this.collector === null
      ? collectLive(this.gh, viewer, { previous: this.raw, allowConditional: !manual })
      : await this.collector(viewer)) as Raw;
    const stateDb = this.stateDb();
    const dbMtime = stateDb && isFile(stateDb) ? statSync(stateDb).mtimeMs / 1000 : null;
    const prKeys = iter(or(get(raw, "prs"), [])).map(p => at(p, "key"));
    let inferred: Dict;
    if (
      this.inferred !== null &&
      stateDb === this.inferredDb &&
      dbMtime === this.inferredMtime &&
      prKeys.every(k => Object.hasOwn(this.inferred!, str(k)))
    ) {
      inferred = {};
      for (const k of prKeys) put(inferred, str(k), get(this.inferred, k));
    } else if (stateDb && isFile(stateDb)) {
      inferred = inferPrOwners(iter(or(get(raw, "prs"), [])), stateDb);
    } else {
      inferred = {};
    }
    this.raw = raw;
    this.inferred = inferred;
    this.inferredDb = stateDb;
    this.inferredMtime = dbMtime;
    this.at = this.clock();
    const first = at(or(get(raw, "errors"), () => [null]), 0);
    this.lastError = first === null || first === undefined ? null : (first as string);
    if (truthy(this.lastError) && isRateLimitError(this.lastError)) {
      this.noteRateLimitError(this.lastError);
    } else if (!truthy(this.lastError)) {
      this.rateLimitStrikes = 0;
      this.backoffUntil = 0;
    }
    if (this.cachePath !== null) {
      saveDiskCache(this.cachePath, raw, inferred, stateDb, this.warn);
    }
    await this.settleLinks(raw);
    if (this.onUpdate !== null) {
      try {
        await this.onUpdate();
      } catch (error) {
        this.warn(`prs: update callback failed: ${errorText(error)}`);
      }
    }
  }
}

