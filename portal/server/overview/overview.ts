/** group_overview.py: live thread status, summaries and artifacts of grouped chats, read strictly
 * read-only from the agent's state.db. Every regex is Python's, rebuilt from transcript/py.ts pieces
 * (Python's `\s`, `\w`, Unicode `\d`, IGNORECASE folding and `\b`). */
import type { Database } from "bun:sqlite";
import { BOL, END, EOL, NOT_S, PyCrash, PyFloat, PyValueError, S, SPACE_CLASS, START, W, WORD_CLASS, ci, compareStr, isMapping, item, pyIter, pyLen, pyLower, pySlice, pySplitlines, pyStrip, squash, truthy } from "../transcript/py.ts";
import { withoutSignOffForOverview } from "../transcript/signoff.ts";
import { CRON_DELIVERY, FROM_THREAD } from "../transcript/transcript.ts";
import { DIGITS } from "../transcript/unicode-tables.ts";
import { FileError, SqliteError, connectRo, isDir, isFile, joinPath, mustPath, parentPath, pathText, pyPath, readText, rows } from "./db.ts";
import { PyMap, dget, hkey, jsonLoads, num } from "./python.ts";
import { urlparse } from "./url.ts";

const WORKING = "working", NEEDS_YOU = "needs you", INBOX = "inbox";

/** A running turn that has reported nothing for this long is stalled. */
export const SILENT_AFTER = 10 * 60;
/** A user prompt with no reply and no running turn after this long looks dropped. */
export const DROPPED_AFTER = 5 * 60;
/** Past this, an unanswered prompt is old history rather than a live stall. */
export const DROPPED_UNTIL = 2 * 86400;
/** An open tool call without a result for this long is stalled, unless it waits on CI. */
export const TOOL_STALL_AFTER = 30 * 60;
export const SCAN_LIMIT = 4000;
const TAIL_ROWS = 12, TAIL_CHARS = 4000, SNIPPET_CHARS = 160, PROSE_CHARS = 600;
const KEEP_PATHS = 8, KEEP_BRANCHES = 8, KEEP_PREVIEWS = 8, SHOWN_PRS = 4, SHOWN_PREVIEWS = 3, HOME_DEPTH = 8;

export const STATUS_NEEDS_YOU = "needs_you", STATUS_WORKING = "working", STATUS_WAITING = "waiting", STATUS_IDLE = "idle", STATUS_DONE = "done";
export const VALID_TASK_STATES = [STATUS_NEEDS_YOU, STATUS_WORKING, STATUS_WAITING, STATUS_IDLE, STATUS_DONE];
export const STATUS_ORDER: Record<string, number> = { [STATUS_NEEDS_YOU]: 0, [STATUS_WORKING]: 1, [STATUS_WAITING]: 2, [STATUS_IDLE]: 3, [STATUS_DONE]: 4 };
const UNKNOWN_STATUS = 9;

const D = `[${DIGITS.map(([c]) => `\\u{${c.toString(16)}}`).join("")}]`;
const B_START = `(?<!${W})`, B_END = `(?!${W})`;
const ciOpt = (ch: string) => `(?:${ci(ch)})?`;
const PATH_ARG = `((?:"[^"]+")|(?:'[^']+')|[^${SPACE_CLASS};&|]+)`;

export const PULL = new RegExp(`https://github\\.com/([${WORD_CLASS}.\\-]+)/([${WORD_CLASS}.\\-]+)/pull/(${D}+)`, "gu");
export const URL = new RegExp(`https?://[^${SPACE_CLASS}<>()\\[\\]{}"'\`|]+`, "gu");
const REVIEW_TITLE = new RegExp(`(?:${START}|[${SPACE_CLASS}·:|/\\-])${ci("review")}${B_END}`, "u");
const CI_WAIT = new RegExp(
  `${ci("gh")}${S}+(?:${ci("pr")}${S}+${ci("checks")}|${ci("run")}${S}+(?:${ci("watch")}|${ci("view")}|${ci("list")}))` +
  `|${ci("wait")}[-_]${ci("for")}[-_]${ci("ci")}|${ci("check")}${ciOpt("s")}${S}+--${ci("watch")}` +
  `|${ci("until")}${S}+[^\\n]*${B_START}${ci("gh")}${B_END}|${ci("sleep")}${S}+${D}{2,}`,
  "u",
);
const CI_PROSE = new RegExp(
  `${B_START}(?:${ci("waiting ")}(?:${ci("on")}|${ci("for")}) (?:${ci("ci")}|${ci("checks")}|${ci("the checks")}|${ci("the build")}|${ci("review")})` +
  `|${ci("ci is ")}(?:${ci("running")}|${ci("pending")})|${ci("once ci")}|${ci("checks are ")}(?:${ci("running")}|${ci("pending")})` +
  `|${ci("when ci ")}(?:${ci("is ")})?(?:${ci("green")}|${ci("finishes")}|${ci("passes")})|${ci("watching ci")})${B_END}`,
  "u",
);
const MEDIA_LINE = new RegExp(`${BOL}${S}*MEDIA:[^\\n]+${EOL}`, "gu");
const MARKUP = new RegExp(`\\*\\*|__|\`+|${BOL}#+${S}*`, "gu");
const CD_PREFIX = new RegExp(`^${S}*cd${S}+${PATH_ARG}`, "u");
const GIT_C = new RegExp(`${B_START}git${S}+-C${S}+${PATH_ARG}`, "gu");
const WORKTREE_ADD = new RegExp(`${B_START}git(?:${S}+-C${S}+${NOT_S}+)?${S}+worktree${S}+add${S}+(?:(?:-b|-B)${S}+(${NOT_S}+)${S}+)?(?:--?${NOT_S}+${S}+)*(${NOT_S}+)`, "gu");
const NEW_BRANCH = new RegExp(`${B_START}git${S}+(?:checkout${S}+-[bB]|switch${S}+-[cC])${S}+(${NOT_S}+)`, "gu");
const PUSH_BRANCH = new RegExp(`${B_START}git${S}+push${S}+(?:-u|--set-upstream)${S}+${NOT_S}+${S}+(?:HEAD:)?([${WORD_CLASS}./\\-]+)`, "gu");
const KEY_SEGMENT = new RegExp(`^[A-Za-z0-9_\\-]{24,}${END}`, "u");

/** `(value or "")` before a regex: anything truthy that isn't text fails in Python. */
function text(value: unknown): string {
  if (!truthy(value)) return "";
  if (typeof value !== "string") throw new PyCrash("expected string or bytes-like object");
  return value;
}
const findall = (re: RegExp, s: string) => Array.from(s.matchAll(re), (m) => (m.length > 2 ? m.slice(1).map((g) => g ?? "") : m.length === 2 ? (m[1] ?? "") : m[0]));
/** str.rstrip(chars) */
function rstrip(s: string, chars: string) {
  const points = Array.from(s);
  let end = points.length;
  while (end && chars.includes(points[end - 1]!)) end--;
  return points.slice(0, end).join("");
}
/** `value[i]` for a list or str index; a dict from JSON has no int keys. */
function index(value: unknown, i: number): unknown {
  if (Array.isArray(value) || typeof value === "string") {
    const items = typeof value === "string" ? Array.from(value) : value;
    if (i >= items.length) throw new PyCrash("index out of range");
    return items[i];
  }
  throw new PyCrash("not subscriptable by int");
}
/** `d.get(key)` where the key is any DB or JSON value. */
function dictGet(d: unknown, key: unknown): unknown {
  hkey(key);
  return typeof key === "string" ? dget(d, key) : (dget(d, ""), null);
}
/** `x in (str, ...)` */
const among = (x: unknown, options: readonly string[]) => typeof x === "string" && options.includes(x);

/** preview_hosts_for: the origin's parent domain, when it has one (`a.b.c` -> `b.c`). */
export function previewHostsFor(origin: unknown): string[] {
  const host = pyLower(urlparse(text(origin)).hostname ?? "");
  const labels = host.split(".");
  return labels.length >= 3 ? [labels.slice(1).join(".")] : [];
}

export type PullRequest = { key: string; repo: string; number: number | bigint; url: string };
/** pull_requests: each GitHub PR link once, in order of first mention. */
export function pullRequests(value: unknown): PullRequest[] {
  const seen = new Map<string, PullRequest>();
  for (const [owner, repo, number] of findall(PULL, text(value)) as string[][]) {
    const key = `${owner}/${repo}#${number}`;
    if (!seen.has(key)) seen.set(key, { key, repo: `${owner}/${repo}`, number: digitsValue(number!), url: `https://github.com/${owner}/${repo}/pull/${number}` });
  }
  return [...seen.values()];
}
const digitMap = new Map<number, number>(DIGITS);
/** int(text) for a run of `\d`: exact past 2**53, as Python's ints are. */
function digitsValue(s: string): number | bigint {
  let n = 0n;
  for (const ch of s) n = n * 10n + BigInt(digitMap.get(ch.codePointAt(0)!)!);
  return Number.isSafeInteger(Number(n)) ? Number(n) : n;
}

export type Preview = { url: string; label: string };
/** preview_links: links on the preview domains or a loopback port, newest mention last, one per host:port. */
export function previewLinks(value: unknown, hosts: unknown, exclude: unknown = []): Preview[] {
  const found = new Map<string, Preview>();
  for (const raw of findall(URL, text(value)) as string[]) {
    const url = rstrip(raw, ".,;:!?*_");
    let host: string, port: number | null, path: string;
    try {
      const parsed = urlparse(url);
      host = pyLower(parsed.hostname ?? "");
      port = parsed.port();
      path = parsed.path;
    } catch (error) {
      if (error instanceof PyValueError) continue;
      throw error;
    }
    if (!host || host.endsWith("github.com") || contains(exclude, host)) continue;
    const loopback = host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
    if (!loopback && !pyIter(hosts).some((h) => host.endsWith(`.${mustText(h)}`))) continue;
    if (loopback && !port && !host.endsWith(".localhost")) continue;
    if (path.split("/").some((seg) => KEY_SEGMENT.test(seg))) continue;
    const label = !port ? host : `${host}:${port}`;
    found.delete(label);
    found.set(label, { url, label });
  }
  return [...found.values()];
}
function mustText(value: unknown) {
  if (typeof value !== "string") throw new PyCrash("can only concatenate str");
  return value;
}
/** `host in exclude` */
function contains(container: unknown, x: string) {
  if (typeof container === "string") return container.includes(x);
  if (Array.isArray(container)) return container.some((v) => v === x);
  if (container instanceof Map) return container.has(x);
  if (isMapping(container)) return Object.hasOwn(container, x);
  throw new PyCrash("argument is not iterable");
}

function unquote(path: string) {
  const first = pySlice(path, 0, 1);
  return '"\''.includes(first) && pySlice(path, -1) === first ? pySlice(path, 1, -1) : path;
}

/** tool_places: directories and branches a message's tool calls worked in. */
export function toolPlaces(toolCalls: unknown): [string[], string[]] {
  let calls: unknown;
  try {
    calls = typeof toolCalls === "string" ? jsonLoads(toolCalls) : truthy(toolCalls) ? toolCalls : [];
  } catch (error) {
    if (error instanceof PyValueError) return [[], []];
    throw error;
  }
  const paths: string[] = [], branches: string[] = [];
  for (const call of Array.isArray(calls) ? calls : []) {
    const fn = truthy(call) ? dget(call, "function") : null;
    const fun = truthy(fn) ? fn : new Map();
    let args: unknown;
    try {
      args = jsonLoads(truthy(dget(fun, "arguments")) ? dget(fun, "arguments") : "{}");
    } catch (error) {
      if (error instanceof PyValueError) continue;
      throw error;
    }
    if (!isMapping(args)) continue;
    for (const key of ["workdir", "cwd"]) {
      const v = dget(args, key);
      if (typeof v === "string" && v.startsWith("/")) paths.push(v);
    }
    const c = dget(args, "command");
    const command = typeof c === "string" ? c : "";
    if (!command) continue;
    const cd = CD_PREFIX.exec(command);
    if (cd) paths.push(unquote(cd[1]!));
    paths.push(...(findall(GIT_C, command) as string[]).map(unquote));
    for (const [branch, where] of findall(WORKTREE_ADD, command) as string[][]) {
      paths.push(unquote(where!));
      if (branch) branches.push(branch);
    }
    branches.push(...(findall(NEW_BRANCH, command) as string[]), ...(findall(PUSH_BRANCH, command) as string[]));
  }
  return [paths.filter((p) => p.startsWith("/")), branches];
}

/** checkout_branch: the branch checked out at or above `path`, from `.git/HEAD`, without git. */
export function checkoutBranch(path: unknown, home: string = process.env.HOME ?? ""): string | null {
  let here = pyPath(mustPath(path));
  const top = pyPath(home);
  for (let i = 0; i < HOME_DEPTH; i++) {
    if (here === top) return null;
    const dot = joinPath(here, ".git");
    try {
      let head: string | null = null;
      if (isFile(dot)) {
        const line = pyStrip(readText(dot));
        const gitdir = line.startsWith("gitdir:") ? pyPath(pyStrip(line.slice(line.indexOf(":") + 1))) : null;
        head = joinPath(gitdir !== null && gitdir.startsWith("/") ? gitdir : joinPath(here, gitdir ?? ""), "HEAD");
      } else if (isDir(dot)) head = joinPath(dot, "HEAD");
      if (head !== null) {
        if (head.includes("\0")) throw new PyValueError("embedded null byte");
        const ref = pyStrip(readText(head));
        return ref.startsWith("ref: refs/heads/") ? ref.slice(ref.indexOf("refs/heads/") + "refs/heads/".length) : null;
      }
    } catch (error) {
      if (error instanceof FileError) return null;
      throw error;
    }
    if (parentPath(here) === here) return null;
    here = parentPath(here);
  }
  return null;
}

/** clean_snippet: one plain line from a reply, cut at a word with an ellipsis. */
export function cleanSnippet(value: unknown, limit: number = SNIPPET_CHARS): string {
  if (!truthy(value)) return "";
  let body = withoutSignOffForOverview(text(value));
  body = body.replace(MEDIA_LINE, "").replace(FROM_THREAD, "").replace(URL, "").replace(MARKUP, "");
  const lines = pySplitlines(body).map(squash).filter(Boolean);
  if (!lines.length) return "";
  const joined = lines.join(" ");
  if (pyLen(joined) <= limit) return joined;
  const head = pySlice(joined, 0, limit - 1);
  const space = head.lastIndexOf(" ");
  const cut = space < 0 ? head : head.slice(0, space);
  return (cut || head) + "…";
}

export type Classify = {
  archived: unknown; busy: unknown; queued: unknown; paused: unknown; activity_at: unknown; now: unknown;
  last_role: unknown; last_at: unknown; last_text: unknown; open_tool: unknown;
  hub_status?: unknown; has_request?: unknown; explicit_state?: unknown;
};
/** classify_thread: the status dot (`needs_you`, `working`, `waiting`, `idle`, `done`) and its reason. */
export function classifyThread(k: Classify): [string, string] {
  if (truthy(k.has_request)) return [STATUS_NEEDS_YOU, "Needs approval"];
  if (truthy(k.paused)) return [STATUS_NEEDS_YOU, "Paused after restart"];
  const now = () => num(k.now);
  if (truthy(k.busy) || k.hub_status === WORKING) {
    if (truthy(k.open_tool) && CI_WAIT.test(text(index(k.open_tool, 0)))) return [STATUS_WAITING, "Waiting on CI"];
    if (truthy(k.open_tool) && now() - num(index(k.open_tool, 1)) > TOOL_STALL_AFTER) return [STATUS_NEEDS_YOU, "Tool stalled"];
    if (truthy(k.activity_at) && now() - num(k.activity_at) > SILENT_AFTER && k.hub_status !== WORKING) return [STATUS_NEEDS_YOU, "No progress"];
    return [STATUS_WORKING, ""];
  }
  if (truthy(k.queued)) return [STATUS_WORKING, "Queued"];
  if (among(k.explicit_state, VALID_TASK_STATES)) return [k.explicit_state as string, ""];
  if (truthy(k.archived)) return [STATUS_DONE, "Archived"];
  if (k.last_role === "user" && truthy(k.last_at)) {
    const age = now() - num(k.last_at);
    if (DROPPED_AFTER < age && age < DROPPED_UNTIL) return [STATUS_NEEDS_YOU, "No reply"];
  }
  if (k.last_role === "assistant") {
    const reply = pyStrip(withoutSignOffForOverview(text(k.last_text)));
    if (CI_PROSE.test(pySlice(reply, -PROSE_CHARS))) return [STATUS_WAITING, "Waiting on CI"];
    if (rstrip(reply, "`*_ )\n").endsWith("?")) return [STATUS_NEEDS_YOU, "Asked you"];
  }
  if (k.hub_status === NEEDS_YOU) return [STATUS_NEEDS_YOU, "Needs input"];
  return [STATUS_IDLE, ""];
}

/** is_background_thread: archived, the notifications chat, or a review spawned from another thread. */
export function isBackgroundThread(k: { archived: unknown; title: unknown; parent: unknown; chat_id: unknown }): boolean {
  if (truthy(k.archived)) return true;
  if (k.chat_id === INBOX) return true;
  return k.parent !== null && k.parent !== undefined && REVIEW_TITLE.test(text(k.title));
}

type Tail = [unknown, unknown, unknown, unknown, unknown];
export type TailInfo = [unknown, unknown, string, string, [string, unknown] | null];
/** _tail_info: from a chat's newest rows (newest first), the last prompt or reply and an open tool call. */
export function tailInfo(tail: Tail[]): TailInfo {
  const results = new Set<string>();
  for (const row of tail) if (row[0] === "tool" && truthy(row[3])) results.add(hkey(row[3]));
  const answered = (id: unknown) => results.has(hkey(id));
  let openTool: [string, unknown] | null = null;
  for (const [role, , toolCalls, , at] of tail) {
    if (role === "assistant" && truthy(toolCalls)) {
      let calls: unknown;
      try {
        calls = jsonLoads(toolCalls);
      } catch (error) {
        if (!(error instanceof PyValueError)) throw error;
        calls = [];
      }
      for (const call of Array.isArray(calls) ? calls : []) {
        const c = truthy(call) ? call : new Map();
        if (answered(dget(c, "id")) || answered(dget(c, "call_id"))) continue;
        const fn = dget(call, "function");
        const fun = truthy(fn) ? fn : new Map();
        let args: unknown;
        try {
          args = jsonLoads(truthy(dget(fun, "arguments")) ? dget(fun, "arguments") : "{}");
        } catch (error) {
          if (!(error instanceof PyValueError)) throw error;
          args = new Map();
        }
        const command = isMapping(args) ? dget(args, "command") : null;
        const name = dget(fun, "name");
        openTool = [typeof command === "string" ? command : truthy(name) ? (name as string) : "", truthy(at) ? at : new PyFloat(0)];
      }
      break;
    }
    if (among(role, ["user", "assistant"])) break;
  }

  let lastRole: unknown = null, lastAt: unknown = null, lastText = "", lastAssistant = "";
  for (const [role, content, toolCalls, , at] of tail) {
    if (role === "assistant" && truthy(content) && !truthy(lastAssistant)) lastAssistant = content as string;
    if (lastRole !== null) {
      if (truthy(lastAssistant)) break;
      continue;
    }
    if (role === "assistant" && !truthy(content) && truthy(toolCalls)) continue;
    if (role === "user" && CRON_DELIVERY.test(text(content))) {
      [lastRole, lastAt, lastText] = ["assistant", at, ""];
      continue;
    }
    if (among(role, ["user", "assistant"])) [lastRole, lastAt, lastText] = [role, at, truthy(content) ? (content as string) : ""];
  }
  return [lastRole, lastAt, lastText, lastAssistant, openTool];
}

type Pr = PullRequest & { at: unknown };
class Scan {
  lastId: unknown = 0;
  prs = new Map<string, Pr>();
  previews = new Map<string, Preview>();
  paths: string[] = [];
  branches: string[] = [];
  parent: { id: string; title: string } | null = null;
  firstUser: unknown = null;
}

export type Thread = Record<string, unknown>;
type Home = unknown | (() => unknown);
export type InspectOptions = { statusOnly?: boolean; hub_status?: unknown; request_sessions?: unknown[] | null; thread_meta?: unknown };

/** GroupInspector: reads live group thread status, summaries and artifacts strictly read-only. */
export class GroupInspector {
  readonly previewHosts: string[];
  readonly ownHosts: string[];
  private lastState: string | null = null;
  private scans = new PyMap<Scan>();

  constructor(private readonly home: Home, { previewHosts = [], ownHosts = [], clock = () => Date.now() / 1000 }: { previewHosts?: unknown; ownHosts?: unknown; clock?: () => number } = {}) {
    this.previewHosts = pyIter(previewHosts).filter(truthy).map((h) => pyLower(mustText(h)).replace(/^\.+/, ""));
    this.ownHosts = pyIter(ownHosts).filter(truthy).map((h) => pyLower(mustText(h)));
    this.clock = clock;
  }
  private readonly clock: () => number;

  get state(): string {
    const raw = typeof this.home === "function" ? (this.home as () => unknown)() : this.home;
    return raw !== null && raw !== undefined ? joinPath(pathText(raw), "state.db") : ".";
  }
  reset() {
    this.scans = new PyMap();
    this.lastState = null;
  }
  get available(): boolean {
    return isFile(this.state);
  }

  private scanMessages(db: Database, sid: unknown): Scan {
    let scan = this.scans.get(sid);
    if (scan === undefined) this.scans.set(sid, (scan = new Scan()));
    const found = rows(db, "SELECT id, role, content, tool_calls, timestamp FROM messages WHERE session_id = ? AND id > ? " +
      "AND role IN ('user', 'assistant') AND active = 1 AND COALESCE(observed, 0) = 0 ORDER BY id LIMIT ?", [sid, scan.lastId, SCAN_LIMIT]);
    for (const [rowId, role, content, toolCalls, at] of found) {
      scan.lastId = rowId;
      const body = truthy(content) ? content : "";
      if (role === "user" && scan.firstUser === null) {
        scan.firstUser = rowId;
        const match = FROM_THREAD.exec(text(body));
        if (match) scan.parent = { id: match[2]!, title: match[1]! };
      }
      for (const pr of pullRequests(body)) scan.prs.set(pr.key, { ...pr, at: truthy(at) ? at : new PyFloat(0) });
      for (const link of previewLinks(body, this.previewHosts, this.ownHosts)) {
        scan.previews.delete(link.label);
        scan.previews.set(link.label, link);
      }
      if (role === "assistant" && truthy(toolCalls)) {
        const [paths, branches] = toolPlaces(toolCalls);
        for (const path of paths) {
          const at = scan.paths.indexOf(path);
          if (at >= 0) scan.paths.splice(at, 1);
          scan.paths.push(path);
        }
        scan.paths = scan.paths.slice(-KEEP_PATHS);
        scan.branches = [...scan.branches, ...branches].slice(-KEEP_BRANCHES);
      }
      if (scan.previews.size > KEEP_PREVIEWS) for (const label of [...scan.previews.keys()].slice(0, -KEEP_PREVIEWS)) scan.previews.delete(label);
    }
    return scan;
  }

  private branch(scan: Scan, gitBranch: unknown, cwd: unknown): unknown {
    const candidates = truthy(cwd) ? [cwd, ...scan.paths] : [...scan.paths];
    for (const path of candidates.reverse()) {
      const branch = checkoutBranch(path);
      if (branch) return branch;
    }
    return truthy(gitBranch) ? gitBranch : scan.branches.length ? scan.branches.at(-1)! : null;
  }

  private sessionColumns(db: Database): Set<string> {
    return new Set(rows(db, "PRAGMA table_info(sessions)").map((r) => String(r[1] ?? "")));
  }

  /** Ordered handoff lineage `[oldest, ..., sid]`; returns `[sid]` with zero queries when never handed off. */
  private handoffChain(db: Database, sid: unknown, parentHint: unknown, cols: Set<string>): unknown[] {
    if (!cols.has("parent_session_id") || !cols.has("end_reason") || parentHint === null) return [sid];
    const chain: unknown[] = [sid];
    const seen = new Set<string>([hkey(sid)]);
    let parent: unknown = parentHint;
    if (parent === undefined) {
      const first = rows(db, "SELECT parent_session_id FROM sessions WHERE id = ?", [sid]);
      parent = first.length ? first[0]![0] : null;
    }
    for (let hops = 0; truthy(parent) && hops < 100; hops++) {
      const key = hkey(parent);
      if (seen.has(key)) break;
      const found = rows(db, "SELECT parent_session_id, end_reason FROM sessions WHERE id = ?", [parent]);
      if (!found.length || found[0]![1] !== "handoff") break;
      seen.add(key);
      chain.push(parent);
      parent = found[0]![0];
    }
    return chain.reverse();
  }

  private scanChain(db: Database, sid: unknown, parentHint: unknown, cols: Set<string>): Scan {
    const chain = this.handoffChain(db, sid, parentHint, cols);
    if (chain.length === 1) return this.scanMessages(db, sid);
    const merged = new Scan();
    for (const part of chain) {
      const scan = this.scanMessages(db, part);
      if (!merged.parent && scan.parent) merged.parent = scan.parent;
      for (const [k, pr] of scan.prs) merged.prs.set(k, pr);
      for (const [label, link] of scan.previews) {
        merged.previews.delete(label);
        merged.previews.set(label, link);
      }
      for (const path of scan.paths) {
        const at = merged.paths.indexOf(path);
        if (at >= 0) merged.paths.splice(at, 1);
        merged.paths.push(path);
      }
      merged.branches.push(...scan.branches);
    }
    merged.paths = merged.paths.slice(-KEEP_PATHS);
    merged.branches = merged.branches.slice(-KEEP_BRANCHES);
    if (merged.previews.size > KEEP_PREVIEWS) {
      for (const label of [...merged.previews.keys()].slice(0, -KEEP_PREVIEWS)) merged.previews.delete(label);
    }
    return merged;
  }

  /** All known PRs for a session already authorized by the transcript route, not the dock's top four. */
  sessionPullLinks(session: string) {
    const statePath = this.state;
    if (!isFile(statePath)) return [];
    if (this.lastState !== statePath) this.reset();
    this.lastState = statePath;
    const db = connectRo(statePath);
    try {
      const cols = this.sessionColumns(db);
      return [...this.scanChain(db, session, undefined, cols).prs.values()].map(({ key, url }) => ({ key, url }));
    } finally {
      db.close();
    }
  }

  /** inspect_chats: every portal session whose chat is in `chats`, by session id. */
  inspectChats(chats: unknown[], { hub_status = null, request_sessions = null, thread_meta = null, statusOnly = false }: InspectOptions = {}): Map<unknown, Thread> {
    const set = new PyMap<true>();
    for (const chat of chats) set.set(chat, true);
    const requests = new Set((truthy(request_sessions) ? request_sessions! : []).map(hkey));
    const statePath = this.state;
    if (!set.size || !isFile(statePath)) return new Map();
    const now = this.clock();
    if (this.lastState !== statePath) {
      this.scans = new PyMap();
      this.lastState = statePath;
    }
    const db = connectRo(statePath);
    try {
      return this.inspect(db, set.keys(), now, truthy(hub_status) ? hub_status : new Map(), requests, truthy(thread_meta) ? thread_meta : new Map(), statusOnly);
    } finally {
      db.close();
    }
  }

  private inspect(db: Database, chats: unknown[], now: number, hubStatus: unknown, requests: Set<string>, threadMeta: unknown, statusOnly: boolean) {
    const cols = this.sessionColumns(db);
    const liveOnly = cols.has("ended_at") ? " AND ended_at IS NULL" : "";
    const parentCol = cols.has("parent_session_id") ? ", parent_session_id" : ", NULL";
    const sessions = rows(db, "SELECT id, chat_id, title, archived, auto_archived, pinned, message_count, " +
      `COALESCE(last_activity_at, started_at), last_activity_description, started_at, git_branch, cwd${parentCol} ` +
      `FROM sessions WHERE chat_id IN (${chats.map(() => "?").join(",")}) AND source = 'portal'` +
      `${liveOnly} AND COALESCE(hidden, 0) = 0 ORDER BY COALESCE(last_activity_at, started_at) DESC`, chats);
    const leases = new PyMap<unknown>();
    const admissions = new PyMap<Set<unknown>>();
    optional(() => {
      for (const [id, acquired] of rows(db, "SELECT conversation_id, acquired_at FROM session_turn_leases WHERE expires_at > ?", [now])) leases.set(id, acquired);
    }, () => leases.clear());
    // Python adds each row as the cursor yields it, so rows before one that fails to read stay.
    const admit = ([target, st]: unknown[]) => {
      if (!admissions.has(target)) admissions.set(target, new Set());
      admissions.get(target)!.add(st);
    };
    optional(() => rows(db, "SELECT target_session_id, status FROM session_admissions WHERE status IN ('queued', 'started', 'unknown')").forEach(admit),
      (error) => error.before.forEach(admit));

    const out = new Map<unknown, Thread>();
    for (const [sid, chatId, title, archivedRaw, autoArchived, pinnedRaw, count, active, activityDesc, started, gitBranch, cwd, parentSessionId] of sessions) {
      const archived = truthy(archivedRaw) || truthy(autoArchived);
      const scan = statusOnly ? null : this.scanChain(db, sid, parentSessionId, cols);
      const tail = rows(db, `SELECT role, substr(content, 1, ${TAIL_CHARS}), tool_calls, tool_call_id, timestamp FROM messages ` +
        `WHERE session_id = ? AND active = 1 AND COALESCE(observed, 0) = 0 ORDER BY id DESC LIMIT ${TAIL_ROWS}`, [sid]) as Tail[];
      const statusSet = admissions.get(sid) ?? new Set();
      const busy = leases.has(sid) || statusSet.has("started");
      const [lastRole, lastAt, lastText, lastAssistant, openTool] = tailInfo(tail);
      const found = dictGet(threadMeta, chatId);
      const meta = truthy(found) ? found : new Map();
      const explicitState = dget(meta, "task_state");
      const [status, reason] = classifyThread({
        archived, busy, queued: statusSet.has("queued"), paused: statusSet.has("unknown"), activity_at: active, now,
        last_role: lastRole, last_at: lastAt, last_text: lastText, open_tool: openTool, hub_status: dictGet(hubStatus, sid),
        has_request: requests.has(hkey(sid)), explicit_state: explicitState,
      });
      if (!scan) {
        out.set(sid, { status });
        continue;
      }
      const summary = truthy(dget(meta, "summary")) ? dget(meta, "summary") : cleanSnippet(lastAssistant);
      const activity = busy || status === STATUS_WORKING ? pyStrip(text(activityDesc)) : "";
      const prs = stableSort([...scan.prs.values()], (p) => -num(p.at), (a, b) => a - b).slice(0, SHOWN_PRS).map((p) => ({ key: p.key, url: p.url }));
      const previews = [...scan.previews.values()].slice(-SHOWN_PREVIEWS).reverse();
      const branch = this.branch(scan, gitBranch, cwd);
      const links = pyIter(truthy(dget(meta, "links")) ? dget(meta, "links") : []);
      out.set(sid, {
        id: sid, chat: chatId, title: truthy(title) ? title : "untitled", status, task_state: explicitState, reason, activity, summary,
        last_active: truthy(active) ? active : truthy(started) ? started : new PyFloat(0), started_at: truthy(started) ? started : new PyFloat(0),
        message_count: truthy(count) ? count : 0, pinned: truthy(pinnedRaw), archived,
        background: isBackgroundThread({ archived, title: truthy(title) ? title : "", parent: scan.parent, chat_id: chatId }),
        prs, previews, branch, links, parent: scan.parent,
      });
    }
    return out;
  }
}

/** `try: ... except sqlite3.OperationalError:` */
function optional(run: () => void, fallback: (error: SqliteError) => void) {
  try {
    run();
  } catch (error) {
    if (!(error instanceof SqliteError) || error.type !== "OperationalError") throw error;
    fallback(error);
  }
}

function stableSort<T, K>(items: T[], key: (item: T) => K, compare: (a: K, b: K) => number): T[] {
  const keyed = items.map((item) => [key(item), item] as const);
  return keyed.sort((a, b) => compare(a[0], b[0])).map(([, item]) => item);
}

/** Python's `<` between two key elements. */
function less(a: unknown, b: unknown): number {
  const n = (v: unknown) => typeof v === "number" || typeof v === "boolean" || v instanceof PyFloat;
  if (n(a) && n(b)) return num(a) - num(b);
  if (typeof a === "string" && typeof b === "string") return compareStr(a, b);
  throw new PyCrash("'<' not supported between instances");
}
/** Python's `==` between two key elements. */
function equal(a: unknown, b: unknown) {
  const n = (v: unknown) => typeof v === "number" || typeof v === "boolean" || v instanceof PyFloat;
  if (n(a) && n(b)) return num(a) === num(b);
  return a === b || (a === undefined && b === null) || (a === null && b === undefined);
}
function tupleCompare(x: unknown[], y: unknown[]) {
  for (let i = 0; i < x.length; i++) if (!equal(x[i], y[i])) return less(x[i], y[i]);
  return 0;
}

/** sort_threads: needs_you, working, waiting, idle, done; then most recently active; then id. */
export function sortThreads(threads: unknown): unknown[] {
  return stableSort(pyIter(threads), (t) => {
    const status = item(t, "status");
    hkey(status);
    const order = typeof status === "string" && Object.hasOwn(STATUS_ORDER, status) ? STATUS_ORDER[status]! : UNKNOWN_STATUS;
    const last = dget(t, "last_active");
    return [order, -num(truthy(last) ? last : 0), item(t, "id")];
  }, tupleCompare);
}

/** summarize_counts: how many threads are active, background, and in each status. */
export function summarizeCounts(threads: unknown): Record<string, number> {
  const items = pyIter(threads);
  const counts: Record<string, number> = { total: items.length, active: 0, background: 0, [STATUS_NEEDS_YOU]: 0, [STATUS_WORKING]: 0, [STATUS_WAITING]: 0, [STATUS_IDLE]: 0, [STATUS_DONE]: 0 };
  for (const t of items) {
    if (truthy(dget(t, "background"))) counts.background!++;
    else counts.active!++;
    const st = dget(t, "status");
    hkey(st);
    if (typeof st === "string" && Object.hasOwn(counts, st)) counts[st]!++;
  }
  return counts;
}

