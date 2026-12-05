/** offline.py: a chat's transcript read straight from the agent's session store while no gateway is
 * connected, projected from the table alone.
 *
 * Python first runs `offline.py` in a child process that imports Hermes's own projection
 * (`tui_gateway`, `persistence_assembly`, `hermes_state`). The Bun agent ships none of those, so on a
 * current install that child always exits 1 and Python falls back to the table projection. This
 * port is that fallback; the parity check runs the Python side with the child enabled, so it proves
 * the two give the same answer on a real install.
 */
import { PyCrash, PyFloat, PyValueError, isMapping, item, pyIter, pySlice, pySplitlines, pyStrip, truthy } from "../transcript/py.ts";
import { OperationalError, searchSessions as searchHome } from "../transcript/search.ts";
import { SqliteError, connectRo, isDir, isFile, joinPath, listDir, mustPath, pathText, pyPath, rows } from "./db.ts";
import { PyMap, dget, hkey, jsonDumpsDefaultStr, jsonLoads } from "./python.ts";
import { pyJsonDumps, compareStr } from "../transcript/py.ts";

/** A tool result kept with its call, for readers that ask for results. */
export const RESULT_CHARS = 2000;
export const CONTEXT_CHARS = 80;
const SEARCH_LIMIT = 20;
const CONTEXT_KEYS = ["command", "path", "query", "url", "code", "name", "action", "text"];

type Row = Record<string, unknown>;

/** with_results: tool rows of a projected transcript, each with the start of its result from the raw history. */
export function withResults(messages: unknown, history: unknown): unknown[] {
  const results = new PyMap<string>();
  for (const row of pyIter(truthy(history) ? history : [])) {
    if (isMapping(row) && dget(row, "role") === "tool" && truthy(dget(row, "tool_call_id"))) {
      const raw = dget(row, "content");
      const content = typeof raw === "string" ? raw : jsonDumpsDefaultStr(raw);
      results.set(item(row, "tool_call_id"), pySlice(content, 0, RESULT_CHARS));
    }
  }
  return pyIter(messages).map((message) => {
    if (dget(message, "role") !== "tool" || !results.has(dget(message, "tool_call_id"))) return message;
    if (message instanceof Map ? message.has("result") : Object.hasOwn(message as Row, "result")) return message;
    const result = results.get(dget(message, "tool_call_id"));
    return message instanceof Map ? new Map([...message, ["result", result]]) : { ...(message as Row), result };
  });
}

/** _query: rows from a home's state.db, or none when it has no state.db. */
function query(home: string, sql: string, args: unknown[] = []): unknown[][] {
  const state = joinPath(home, "state.db");
  if (!isFile(state)) return [];
  const db = connectRo(state);
  try {
    return rows(db, sql, args);
  } finally {
    db.close();
  }
}

/** original_user_messages: a model turn can join several user messages; show the originals instead,
 * but only if they account for the entire joined text. */
export function originalUserMessages(home: string, history: Row[]): Row[] {
  const bundles = history.map((r, i) => [i, r] as const).filter(([, r]) => r.role === "user" && !truthy(r.display_kind) && truthy(r._absorbed_message_uids));
  if (!bundles.length) return history;
  const positions = new PyMap<number>();
  history.forEach((r, i) => {
    if (r.role === "user" && truthy(r.message_uid) && !truthy(r._absorbed_message_uids)) positions.set(r.message_uid, i);
  });
  const slots: Row[][] = history.map((row) => [row]);
  const restored = new Set<string>();
  for (const [index, bundle] of bundles) {
    const uids = [bundle.message_uid ?? null, ...pyIter(bundle._absorbed_message_uids)];
    const parts = new PyMap<Row>();
    for (const u of uids) if (positions.has(u)) parts.set(u, history[positions.get(u)!]!);
    const missing = uids.filter((u) => !parts.has(u));
    if (missing.length && truthy(bundle._row_id)) {
      // Older generations keep the originals only as inactive rows: look up members this bundle names, in its own session.
      const found = query(home, "SELECT m.message_uid, m.id, m.content, m.timestamp, m.display_kind, m.display_metadata " +
        "FROM messages AS b JOIN messages AS m ON m.session_id=b.session_id WHERE b.id=? " +
        "AND m.role='user' AND m.message_uid IN (SELECT value FROM json_each(?)) " +
        "AND m.absorbed_message_uids IS NULL AND m.id<b.id AND (m.display_metadata IS NULL OR json_valid(m.display_metadata)) ORDER BY m.id",
        [bundle._row_id, pyJsonDumps(missing)]);
      for (const [uid, rowId, content, timestamp, kind, metadata] of found) {
        const meta = truthy(metadata) ? jsonLoads(metadata) : null;
        if (!parts.has(uid)) parts.set(uid, { role: "user", content, _row_id: rowId, timestamp, message_uid: uid, display_kind: kind, display_metadata: meta });
      }
    }
    if (!uids.every((u) => typeof (parts.get(u) ?? {}).content === "string")) continue;
    if (uids.map((u) => parts.get(u)!.content as string).join("\n\n") !== item(bundle, "content")) continue;
    slots[index] = [];
    let pending: Row[] = [], anchor: number | null = null;
    for (const uid of uids) {
      if (positions.has(uid)) {
        anchor = positions.get(uid)!;
        slots[anchor]!.unshift(...pending);
        pending = [];
      } else if (!restored.has(hkey(parts.get(uid)!._row_id))) {
        restored.add(hkey(parts.get(uid)!._row_id));
        pending.push(parts.get(uid)!);
      }
    }
    slots[anchor === null ? index : anchor]!.push(...pending);
  }
  return slots.flat();
}

/** _homes: the home and its profiles' homes, sorted, that have a state.db. */
export function homes(home: unknown): string[] {
  const root = pyPath(mustPath(home));
  const profiles = joinPath(root, "profiles");
  const found = [root];
  if (isDir(profiles)) found.push(...listDir(profiles).map((name) => joinPath(profiles, name)).filter((p) => isFile(joinPath(p, "state.db"))).sort(compareStr));
  return found;
}

/** _context: a one-line preview of a call's arguments, like the one shown beside the tool's name. */
export function context(args: unknown): string {
  if (!isMapping(args)) return "";
  const first = (value: unknown) => (typeof value === "string" && pyStrip(value) ? pySlice(pySplitlines(pyStrip(value))[0]!, 0, CONTEXT_CHARS) : null);
  for (const key of CONTEXT_KEYS) {
    const line = first(dget(args, key));
    if (line !== null) return line;
  }
  for (const value of args instanceof Map ? args.values() : Object.values(args)) {
    const line = first(value);
    if (line !== null) return line;
  }
  return "";
}

/** _lineage: the session and the ones it continues (compaction starts a child), oldest first. */
export function lineage(home: unknown, session: unknown): unknown[] {
  const path = mustPath(home);
  const chain: unknown[] = [], seen = new Set<string>();
  let current = session;
  while (truthy(current) && !seen.has(hkey(current))) {
    seen.add(hkey(current));
    chain.push(current);
    const found = query(path, "SELECT parent_session_id FROM sessions WHERE id=?", [current]);
    current = found.length ? found[0]![0] : null;
  }
  return chain.reverse();
}

/** The `except (TypeError, ValueError, AttributeError)` Python wraps around a call list. */
const tolerated = (error: unknown) => error instanceof PyCrash || error instanceof PyValueError;

/** raw_thread: the transcript from the table alone. */
export function rawThread(home: unknown, session: unknown): { title: unknown; messages: unknown[] } {
  const path = mustPath(home);
  const columns = new Set(query(path, "PRAGMA table_info(messages)").map((row) => hkey(row[1])));
  const has = (name: string) => columns.has(hkey(name));
  const active = has("active") ? " AND COALESCE(active, 1)=1" : "";
  const kind = has("display_kind") ? ", display_kind" : ", NULL";
  const identity = ["message_uid", "absorbed_message_uids", "display_kind", "display_metadata"].every(has) ? ", message_uid, absorbed_message_uids" : ", NULL, NULL";
  const history: Row[] = [], messages: unknown[] = [];
  const calls = new PyMap<[unknown, unknown]>();
  for (const sid of lineage(path, session)) {
    const found = query(path, `SELECT id, role, content, tool_call_id, tool_calls, tool_name, timestamp${kind}${identity} FROM messages WHERE session_id=?${active} ORDER BY id`, [sid]);
    for (const [rowId, role, content, callId, toolCalls, toolName, timestamp, displayKind, uid, absorbed] of found) {
      history.push({ _row_id: rowId, role, content, tool_call_id: callId, tool_calls: toolCalls, tool_name: toolName, timestamp, display_kind: displayKind,
        message_uid: uid, _absorbed_message_uids: truthy(absorbed) ? jsonLoads(absorbed) : [] });
    }
  }
  for (const row of originalUserMessages(path, history)) {
    const { _row_id: rowId, role, content, timestamp } = row;
    const callId = row.tool_call_id ?? null, toolCalls = row.tool_calls ?? null, toolName = row.tool_name ?? null, displayKind = row.display_kind ?? null;
    if (displayKind === "hidden") continue;
    if (role === "assistant" && truthy(toolCalls)) {
      try {
        const decoded = jsonLoads(toolCalls);
        for (const call of pyIter(truthy(decoded) ? decoded : [])) {
          const fn = dget(call, "function");
          const fun = truthy(fn) ? fn : new Map();
          let args: unknown;
          try {
            args = jsonLoads(truthy(dget(fun, "arguments")) ? dget(fun, "arguments") : "{}");
          } catch (error) {
            if (!tolerated(error)) throw error;
            args = new Map();
          }
          calls.set(dget(call, "id"), [dget(fun, "name"), args]);
        }
      } catch (error) {
        if (!tolerated(error)) throw error;
      }
    }
    if (role === "tool") {
      const [name, args] = calls.has(callId) ? calls.get(callId)! : [null, new Map()];
      const tool: Row = { role: "tool", name: truthy(name) ? name : truthy(toolName) ? toolName : "tool", context: context(args), timestamp };
      if (truthy(callId)) tool.tool_call_id = callId;
      if (truthy(args)) tool.args = args;
      messages.push(tool);
      continue;
    }
    if ((role !== "user" && role !== "assistant") || typeof content !== "string" || !pyStrip(content)) continue;
    messages.push({ role, text: content, row_id: rowId, timestamp, ...(truthy(displayKind) ? { display_kind: displayKind } : {}) });
  }
  const title = query(path, "SELECT title FROM sessions WHERE id=?", [session]);
  return { title: title.length ? (truthy(title[0]![0]) ? title[0]![0] : "") : "", messages: withResults(messages, history) };
}

/** Python's `a > b` between two search timestamps. */
function greater(a: unknown, b: unknown): boolean {
  const n = (v: unknown) => typeof v === "number" || typeof v === "boolean" || v instanceof PyFloat;
  const value = (v: unknown) => (v instanceof PyFloat ? v.value : Number(v));
  if (n(a) && n(b)) return value(a) > value(b);
  if (typeof a === "string" && typeof b === "string") return compareStr(a, b) > 0;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.compare(a, b) > 0;
  throw new PyCrash("'>' not supported between instances");
}

type Hit = Record<string, unknown>;

/** Offline: the hub backend's read calls, answered from the session store while no gateway is there. */
export class Offline {
  constructor(private readonly source: unknown) {}

  get home(): string {
    const raw = typeof this.source === "function" ? (this.source as () => unknown)() : this.source;
    return pyPath(pathText(raw));
  }

  private homeOf(session: unknown): string | null {
    for (const home of homes(this.home)) if (query(home, "SELECT 1 FROM sessions WHERE id=? AND source='portal'", [session]).length) return home;
    return null;
  }

  searchSessions(text: unknown): Hit[] {
    if (typeof text !== "string") throw new PyCrash("'strip' needs a str");
    const found = new Map<string, Hit>();
    for (const home of homes(this.home)) {
      let hits: Hit[];
      try {
        hits = searchHome(home, text) as Hit[];
      } catch (error) {
        if (error instanceof OperationalError) throw new SqliteError("OperationalError", error.message);
        throw error;
      }
      for (const row of hits) {
        const id = row.id as string, prev = found.get(id);
        if (prev === undefined || greater(row.at, prev.at)) found.set(id, row);
      }
    }
    const hits = [...found.values()];
    return hits.sort((a, b) => (greater(a.at, b.at) ? -1 : greater(b.at, a.at) ? 1 : compareStr(b.id as string, a.id as string))).slice(0, SEARCH_LIMIT);
  }

  chatOf(session: unknown): unknown {
    const home = this.homeOf(session);
    const found = home !== null ? query(home, "SELECT chat_id FROM sessions WHERE id=?", [session]) : [];
    return found.length && truthy(found[0]![0]) ? found[0]![0] : null;
  }

  chatsOf(sessions: unknown): Record<string, string> {
    const ids = [...new Set(pyIter(truthy(sessions) ? sessions : []).filter((v): v is string => typeof v === "string" && v.length > 0))];
    const out: Record<string, string> = {};
    if (!ids.length) return out;
    const marks = ids.map(() => "?").join(",");
    for (const home of homes(this.home)) {
      for (const [id, chat] of query(home, `SELECT id, chat_id FROM sessions WHERE source='portal' AND id IN (${marks}) AND chat_id IS NOT NULL`, ids)) {
        if (typeof id === "string" && typeof chat === "string" && chat && !(id in out)) out[id] = chat;
      }
    }
    return out;
  }

  sessionOf(chat: unknown, profile?: string): string | null {
    if (typeof chat !== "string" || !chat) return null;
    return this.sessionsOf([chat], profile)[chat] ?? null;
  }

  sessionsOf(refs: unknown, profile?: string): Record<string, string> {
    const list = [...new Set(pyIter(truthy(refs) ? refs : []).filter((v): v is string => typeof v === "string" && v.length > 0))];
    const out: Record<string, string> = {};
    if (!list.length) return out;
    const marks = list.map(() => "?").join(",");
    for (const home of homes(this.home)) {
      const cols = new Set(query(home, "PRAGMA table_info(sessions)").map((r) => String(r[1] ?? "")));
      if (!cols.size) continue;
      const live = cols.has("ended_at") ? " AND ended_at IS NULL" : "";
      const order = profile && cols.has("profile_name")
        ? "ORDER BY CASE WHEN COALESCE(profile_name, 'default')=? THEN 0 ELSE 1 END, started_at DESC"
        : "ORDER BY started_at DESC";
      const params: unknown[] = profile && cols.has("profile_name") ? [...list, profile] : list;
      for (const [id, chat] of query(home, `SELECT id, chat_id FROM sessions WHERE source='portal' AND chat_id IN (${marks})${live} ${order}`, params)) {
        if (typeof id === "string" && typeof chat === "string" && chat && !(chat in out)) out[chat] = id;
      }
    }
    return out;
  }

  titleOf(session: unknown): unknown {
    for (const home of homes(this.home)) {
      const found = query(home, "SELECT title FROM sessions WHERE id=?", [session]);
      if (found.length) return truthy(found[0]![0]) ? found[0]![0] : "";
    }
    return null;
  }

  thread(session: unknown) {
    const home = this.homeOf(session);
    return home === null ? null : rawThread(home, session);
  }
}

export { SqliteError, connectRo };
