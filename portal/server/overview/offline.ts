/** Read-only fallback reads from local SQLite state.db while no gateway is connected. */
import { isRecord, trimLines } from "../errors.ts";
import { OperationalError, searchSessions as searchHome } from "../transcript/search.ts";
import { SqliteError, connectRo, isDir, isFile, joinPath, listDir, rows } from "./db.ts";

export const RESULT_CHARS = 2000;
export const CONTEXT_CHARS = 80;
const SEARCH_LIMIT = 20;
const CONTEXT_KEYS = ["command", "path", "query", "url", "code", "name", "action", "text"];

type Row = Record<string, unknown>;

function tryJson(value: unknown): unknown {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function withResults(messages: unknown[], history: unknown[]): unknown[] {
  const results = new Map<string, string>();
  for (const row of history) {
    if (isRecord(row) && row.role === "tool" && typeof row.tool_call_id === "string" && row.tool_call_id) {
      const content = typeof row.content === "string" ? row.content : JSON.stringify(row.content);
      results.set(row.tool_call_id, Array.from(content).slice(0, RESULT_CHARS).join(""));
    }
  }
  return messages.map((message) => {
    if (!isRecord(message) || message.role !== "tool" || typeof message.tool_call_id !== "string") return message;
    if (Object.hasOwn(message, "result") || !results.has(message.tool_call_id)) return message;
    return { ...message, result: results.get(message.tool_call_id) };
  });
}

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

export function originalUserMessages(home: string, history: Row[]): Row[] {
  const bundles = history
    .map((r, i) => [i, r] as const)
    .filter(([, r]) => r.role === "user" && !r.display_kind && Array.isArray(r._absorbed_message_uids) && r._absorbed_message_uids.length > 0);
  if (!bundles.length) return history;
  const positions = new Map<unknown, number>();
  history.forEach((r, i) => {
    if (r.role === "user" && r.message_uid && !(Array.isArray(r._absorbed_message_uids) && r._absorbed_message_uids.length)) {
      positions.set(r.message_uid, i);
    }
  });
  const slots: Row[][] = history.map((row) => [row]);
  const restored = new Set<unknown>();
  for (const [index, bundle] of bundles) {
    const uids = [bundle.message_uid ?? null, ...(bundle._absorbed_message_uids as unknown[])];
    const parts = new Map<unknown, Row>();
    for (const u of uids) if (positions.has(u)) parts.set(u, history[positions.get(u)!]!);
    const missing = uids.filter((u) => !parts.has(u));
    if (missing.length && bundle._row_id) {
      const found = query(
        home,
        "SELECT m.message_uid, m.id, m.content, m.timestamp, m.display_kind, m.display_metadata " +
          "FROM messages AS b JOIN messages AS m ON m.session_id=b.session_id WHERE b.id=? " +
          "AND m.role='user' AND m.message_uid IN (SELECT value FROM json_each(?)) " +
          "AND m.absorbed_message_uids IS NULL AND m.id<b.id AND (m.display_metadata IS NULL OR json_valid(m.display_metadata)) ORDER BY m.id",
        [bundle._row_id, JSON.stringify(missing)],
      );
      for (const [uid, rowId, content, timestamp, kind, metadata] of found) {
        if (!parts.has(uid)) {
          parts.set(uid, { role: "user", content, _row_id: rowId, timestamp, message_uid: uid, display_kind: kind, display_metadata: tryJson(metadata) });
        }
      }
    }
    if (!uids.every((u) => typeof parts.get(u)?.content === "string")) continue;
    if (uids.map((u) => parts.get(u)!.content as string).join("\n\n") !== bundle.content) continue;
    slots[index] = [];
    let pending: Row[] = [], anchor: number | null = null;
    for (const uid of uids) {
      if (positions.has(uid)) {
        anchor = positions.get(uid)!;
        slots[anchor]!.unshift(...pending);
        pending = [];
      } else if (!restored.has(parts.get(uid)!._row_id)) {
        restored.add(parts.get(uid)!._row_id);
        pending.push(parts.get(uid)!);
      }
    }
    slots[anchor === null ? index : anchor]!.push(...pending);
  }
  return slots.flat();
}

export function homes(home: string): string[] {
  const profiles = joinPath(home, "profiles");
  const found = [home];
  if (isDir(profiles)) {
    found.push(...listDir(profiles).map((name) => joinPath(profiles, name)).filter((p) => isFile(joinPath(p, "state.db"))).sort());
  }
  return found;
}

export function context(args: unknown): string {
  if (!isRecord(args)) return "";
  const first = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return null;
    const line = trimLines(value.trim())[0] ?? "";
    return Array.from(line).slice(0, CONTEXT_CHARS).join("");
  };
  for (const key of CONTEXT_KEYS) {
    const line = first(args[key]);
    if (line !== null) return line;
  }
  for (const value of Object.values(args)) {
    const line = first(value);
    if (line !== null) return line;
  }
  return "";
}

export function lineage(home: string, session: string): string[] {
  const chain: string[] = [], seen = new Set<string>();
  let current: string | null = session;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    const found = query(home, "SELECT parent_session_id FROM sessions WHERE id=?", [current]);
    current = found.length && typeof found[0]![0] === "string" ? found[0]![0] : null;
  }
  return chain.reverse();
}

export function rawThread(home: string, session: string): { title: string; messages: unknown[] } {
  const columns = new Set(query(home, "PRAGMA table_info(messages)").map((row) => String(row[1] ?? "")));
  const active = columns.has("active") ? " AND COALESCE(active, 1)=1" : "";
  const kind = columns.has("display_kind") ? ", display_kind" : ", NULL";
  const identity = ["message_uid", "absorbed_message_uids", "display_kind", "display_metadata"].every((c) => columns.has(c))
    ? ", message_uid, absorbed_message_uids"
    : ", NULL, NULL";
  const history: Row[] = [], messages: unknown[] = [];
  const calls = new Map<string, [string | null, Record<string, unknown>]>();
  for (const sid of lineage(home, session)) {
    const found = query(home, `SELECT id, role, content, tool_call_id, tool_calls, tool_name, timestamp${kind}${identity} FROM messages WHERE session_id=?${active} ORDER BY id`, [sid]);
    for (const [rowId, role, content, callId, toolCalls, toolName, timestamp, displayKind, uid, absorbed] of found) {
      const parsedAbsorbed = tryJson(absorbed);
      history.push({
        _row_id: rowId, role, content, tool_call_id: callId, tool_calls: toolCalls, tool_name: toolName, timestamp,
        display_kind: displayKind, message_uid: uid, _absorbed_message_uids: Array.isArray(parsedAbsorbed) ? parsedAbsorbed : [],
      });
    }
  }
  for (const row of originalUserMessages(home, history)) {
    const { _row_id: rowId, role, content, timestamp } = row;
    const callId = row.tool_call_id ?? null, toolCalls = row.tool_calls ?? null, toolName = row.tool_name ?? null, displayKind = row.display_kind ?? null;
    if (displayKind === "hidden") continue;
    if (role === "assistant" && typeof toolCalls === "string" && toolCalls) {
      const decoded = tryJson(toolCalls);
      for (const call of Array.isArray(decoded) ? decoded : []) {
        if (!isRecord(call) || typeof call.id !== "string") continue;
        const fn = isRecord(call.function) ? call.function : {};
        const parsedArgs = typeof fn.arguments === "string" ? tryJson(fn.arguments) : fn.arguments;
        calls.set(call.id, [typeof fn.name === "string" ? fn.name : null, isRecord(parsedArgs) ? parsedArgs : {}]);
      }
    }
    if (role === "tool") {
      const [name, args] = typeof callId === "string" && calls.has(callId) ? calls.get(callId)! : [null, {}];
      const tool: Row = { role: "tool", name: name || toolName || "tool", context: context(args), timestamp };
      if (callId) tool.tool_call_id = callId;
      if (Object.keys(args).length) tool.args = args;
      messages.push(tool);
      continue;
    }
    if ((role !== "user" && role !== "assistant") || typeof content !== "string" || !content.trim()) continue;
    messages.push({ role, text: content, row_id: rowId, timestamp, ...(displayKind ? { display_kind: displayKind } : {}) });
  }
  const title = query(home, "SELECT title FROM sessions WHERE id=?", [session]);
  return { title: title.length && typeof title[0]![0] === "string" ? title[0]![0] : "", messages: withResults(messages, history) };
}

function compareAt(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""));
}

type Hit = Record<string, unknown>;

export class Offline {
  constructor(private readonly source: string | (() => string)) {}

  get home(): string {
    return typeof this.source === "function" ? this.source() : this.source;
  }

  private homeOf(session: string): string | null {
    for (const home of homes(this.home)) if (query(home, "SELECT 1 FROM sessions WHERE id=? AND source='portal'", [session]).length) return home;
    return null;
  }

  searchSessions(text: unknown): Hit[] {
    if (typeof text !== "string") return [];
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
        if (prev === undefined || compareAt(row.at, prev.at) > 0) found.set(id, row);
      }
    }
    return [...found.values()]
      .sort((a, b) => compareAt(b.at, a.at) || String(b.id).localeCompare(String(a.id)))
      .slice(0, SEARCH_LIMIT);
  }

  chatOf(session: unknown): string | null {
    if (typeof session !== "string" || !session) return null;
    const home = this.homeOf(session);
    const found = home !== null ? query(home, "SELECT chat_id FROM sessions WHERE id=?", [session]) : [];
    return found.length && typeof found[0]![0] === "string" && found[0]![0] ? found[0]![0] : null;
  }

  chatsOf(sessions: unknown): Record<string, string> {
    const ids = [...new Set((Array.isArray(sessions) ? sessions : []).filter((v): v is string => typeof v === "string" && v.length > 0))];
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
    const list = [...new Set((Array.isArray(refs) ? refs : []).filter((v): v is string => typeof v === "string" && v.length > 0))];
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

  titleOf(session: unknown): string | null {
    if (typeof session !== "string" || !session) return null;
    for (const home of homes(this.home)) {
      const found = query(home, "SELECT title FROM sessions WHERE id=?", [session]);
      if (found.length) return typeof found[0]![0] === "string" ? found[0]![0] : "";
    }
    return null;
  }

  thread(session: unknown) {
    if (typeof session !== "string" || !session) return null;
    const home = this.homeOf(session);
    return home === null ? null : rawThread(home, session);
  }
}

export { SqliteError, connectRo };
