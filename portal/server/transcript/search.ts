/** search.py: read-only message search over a Hermes state.db.
 *
 * Python filters rows with a SQL function (`matches_visible`); bun:sqlite can't register one, so
 * each query here runs twice: once to read every candidate's text and decide visibility in
 * JavaScript, then Python's own ordered query with that set of rows in place of the function
 * (`+m.rowid IN (...)`: the `+` keeps the planner from using it as an index, so the plan and the
 * order of equal sort keys stay as they were). A row whose content isn't text makes Python's
 * function raise, which aborts the whole query; the first pass raises the same way.
 */
import { Database, type SQLiteError } from "bun:sqlite";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { PyCrash, PyFloat, PyValueError, S, ci, compareStr, pyCasefold, pyFind, pyIntText, pyLen, pyLower, pySlice, pySplitlines, pyStrip, squash, truthy } from "./py.ts";

const HIDDEN_LINE = new RegExp(`^${S}*(?:${ci("SECRET")}|${ci("MEDIA")}):`, "u");
const LINE_BREAKS = new Set("\r\n\v\f\x1c\x1d\x1e\x85\u2028\u2029");
export const PAGE_LIMIT = 20;

/** copyable_text: the text without SECRET:/MEDIA: lines. */
export function copyableText(text: unknown) {
  if (!truthy(text)) return "";
  if (typeof text !== "string") throw new PyCrash("not text");
  return pyStrip(pySplitlines(text).filter((line) => !HIDDEN_LINE.test(line)).join("\n"));
}

/** sqlite3.OperationalError: the SQLite result codes Python's sqlite3 raises it for. */
class OperationalError extends Error {}
const OPERATIONAL = new Set([1, 3, 4, 5, 6, 8, 9, 10, 13, 14, 15, 16, 17]);
function sql<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const errno = (error as SQLiteError).errno;
    if (typeof errno === "number" && OPERATIONAL.has(errno & 0xff)) throw new OperationalError((error as Error).message);
    throw new PyCrash((error as Error).message);
  }
}

type Row = unknown[];
const all = (db: Database, text: string, params: unknown[] = []) => sql(() => db.query(text).values(...(params as never[])) as Row[]);

function intOf(value: unknown) {
  if (typeof value === "number") {
    if (Number.isNaN(value)) throw new PyValueError("cannot convert float NaN to integer");
    if (!Number.isFinite(value)) throw new PyCrash("cannot convert float infinity to integer");
    return Math.trunc(value);
  }
  if (typeof value === "string") return pyIntText(value);
  if (value instanceof Uint8Array) {
    if (value.some((b) => b > 127)) throw new PyValueError("invalid literal for int()");
    return pyIntText(new TextDecoder("latin1").decode(value));
  }
  throw new PyValueError("int() argument must be a string or a number");
}

/** _fts_is_complete: state_meta doesn't mark the FTS indexes stale or mid-backfill. */
function ftsIsComplete(db: Database) {
  if (!all(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='state_meta'").length) return true;
  for (const [key, value] of all(db, "SELECT key, value FROM state_meta WHERE key IN ('fts_stale', 'fts_rebuild_high_water')")) {
    if (key === "fts_stale") return false;
    if (value !== null) {
      try {
        if (intOf(value) > 0) return false;
      } catch (error) {
        if (error instanceof PyValueError) return false;
        throw error;
      }
    }
  }
  return true;
}

/** _trigram_status: [available, authoritative] for messages_fts_trigram. */
function trigramStatus(db: Database, ftsComplete: boolean): [boolean, boolean] {
  if (!ftsComplete) return [false, false];
  const row = all(db, "SELECT sql FROM sqlite_master WHERE name='messages_fts_trigram'")[0];
  if (!row || typeof row[0] !== "string") return [false, false];
  const ddl = squash(pyLower(row[0]));
  if (!ddl.includes("fts5") || !ddl.includes("trigram") || ddl.includes("case_sensitive 1") || ddl.includes("case_sensitive=1")) return [false, false];
  return [true, all(db, "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='messages_fts_trigram_insert'").length > 0];
}

const DELEGATE_OR_INVALID_CONFIG = "s.model_config IS NOT NULL AND CASE WHEN json_valid(s.model_config) THEN json_extract(s.model_config, '$._delegate_from') IS NOT NULL ELSE 1 END";

function hasExcludedDelegates(db: Database, sessionColumns: Set<unknown>) {
  if (!sessionColumns.has("model_config")) return false;
  try {
    return all(db, `SELECT 1 FROM sessions s WHERE s.source='portal' AND s.ended_at IS NULL AND ${DELEGATE_OR_INVALID_CONFIG} LIMIT 1`).length > 0;
  } catch (error) {
    if (error instanceof OperationalError) return true;
    throw error;
  }
}

/** Python's `<`/`>` on a (timestamp or id, id) tuple element: numbers with numbers, text with text. */
function compare(x: unknown, y: unknown) {
  const a = x instanceof PyFloat ? x.value : x, b = y instanceof PyFloat ? y.value : y;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return compareStr(a, b);
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.compare(a, b);
  throw new PyCrash("'>' not supported between these types");
}
const tupleCompare = (x: unknown[], y: unknown[]) => {
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const a = x[i] instanceof PyFloat ? (x[i] as PyFloat).value : x[i], b = y[i] instanceof PyFloat ? (y[i] as PyFloat).value : y[i];
    if (a === b) continue;
    const d = compare(x[i], y[i]);
    if (d) return d;
  }
  return x.length - y.length;
};

/** search_sessions: up to 20 portal chats whose visible text holds the query, newest first. */
export function searchSessions(home: string, rawQueryText: string) {
  const rawQuery = pyStrip(rawQueryText);
  const query = pyCasefold(rawQuery);
  const state = join(home, "state.db");
  if (pyLen(query) < 2 || !isFile(state)) return [];
  const db = new Database(realpathSync(state), { readonly: true });
  try {
    sql(() => db.run("PRAGMA busy_timeout = 10000"));
    return run(db, rawQuery, query);
  } finally {
    db.close();
  }
}
function isFile(path: string) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function run(db: Database, rawQuery: string, query: string) {
  const columns = new Set(all(db, "PRAGMA table_info(messages)").map((r) => r[1]));
  const sessionColumns = new Set(all(db, "PRAGMA table_info(sessions)").map((r) => r[1]));
  if (!columns.size || !sessionColumns.size) return [];
  const multiline = Array.from(query).some((ch) => LINE_BREAKS.has(ch));

  // matches_visible, run on every candidate before the ordered query, as SQLite would.
  function matchesVisible(text: unknown) {
    if (!truthy(text)) return false;
    if (typeof text !== "string") throw new OperationalError("user-defined function raised exception");
    if (multiline) return pyCasefold(copyableText(text)).includes(query);
    const folded = pyCasefold(text);
    if (!folded.includes(query)) return false;
    if (!folded.includes("secret:") && !folded.includes("media:")) return true;
    return pyCasefold(copyableText(text)).includes(query);
  }

  let where = "s.source='portal' AND s.ended_at IS NULL AND m.role IN ('user', 'assistant')";
  if (columns.has("display_kind")) where += " AND COALESCE(m.display_kind, '')!='hidden'";
  if (columns.has("active")) where += " AND COALESCE(m.active, 1)=1";
  const archived = sessionColumns.has("archived") ? "COALESCE(s.archived, 0)" : "0";
  const at = columns.has("timestamp") ? "COALESCE(m.timestamp, 0)" : "m.id";
  const from = "FROM messages m JOIN sessions s ON s.id=m.session_id";
  const order = ` ORDER BY ${at} DESC, m.id DESC`;
  const picked = new Map<unknown, [unknown, unknown, unknown]>();

  function collect(extra: string, params: unknown[] = []) {
    const visible = all(db, `SELECT m.rowid, m.content ${from} WHERE ${where}${extra}`, params).filter(([, content]) => matchesVisible(content)).map(([rowid]) => rowid);
    const rows = all(db, `SELECT s.id, m.id, m.rowid, ${at}, typeof(${at}) ${from} WHERE ${where}${extra} AND +m.rowid IN (SELECT value FROM json_each(?))${order}`, [...params, JSON.stringify(visible)]);
    const count = new Set<unknown>();
    for (const [sid, mid, rowid, raw, kind] of rows) {
      // Python's sqlite3 reads a REAL as a float: 4.0 stays 4.0 in the response.
      const timestamp = kind === "real" && typeof raw === "number" && Number.isInteger(raw) ? new PyFloat(raw) : raw;
      count.add(sid);
      const prev = picked.get(sid);
      if (prev === undefined || tupleCompare([timestamp, mid], [prev[0], prev[1]]) > 0) picked.set(sid, [timestamp, mid, rowid]);
      if (count.size >= PAGE_LIMIT) break;
    }
  }
  const tryCollect = (extra: string, params: unknown[] = []) => {
    try {
      collect(extra, params);
      return true;
    } catch (error) {
      if (error instanceof OperationalError) return false;
      throw error;
    }
  };

  const ftsComplete = ftsIsComplete(db);
  let trigramComplete = false;
  const [trigramOk, trigramAuthoritative] = trigramStatus(db, ftsComplete);
  // FTS5 trigram uses simple case folding; skip it when casefold() expands characters (e.g. 'ß' -> 'ss').
  if (pyLen(rawQuery) >= 3 && !multiline && !query.includes("\0") && query === pyLower(rawQuery) && trigramOk) {
    // Quoting the entire phrase makes FTS operators and punctuation literal.
    if (tryCollect(" AND m.id IN (SELECT rowid FROM messages_fts_trigram WHERE messages_fts_trigram MATCH ?)", [`content : "${query.replaceAll('"', '""')}"`])) trigramComplete = trigramAuthoritative;
  }
  if (trigramComplete && hasExcludedDelegates(db, sessionColumns)) {
    // Hermes's trigram view excludes delegate-child sessions; scan only those if any exist.
    if (!tryCollect(` AND ${DELEGATE_OR_INVALID_CONFIG}`)) trigramComplete = false;
  }
  if (!trigramComplete) {
    if (ftsComplete && picked.size < PAGE_LIMIT && !query.includes("\0") && all(db, "SELECT 1 FROM sqlite_master WHERE name='messages_fts'").length) {
      tryCollect(" AND m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)", [`"${query.replaceAll('"', '""')}"`]);
    }
    // Fall back to substring scan when FTS didn't already fill the page (or isn't present).
    if (picked.size < PAGE_LIMIT) {
      try {
        collect("");
      } catch (error) {
        if (error instanceof OperationalError) throw new PyCrash(error.message);
        throw error;
      }
    }
  }
  if (!picked.size) return [];

  // sorted(..., key=(timestamp, sid), reverse=True): stable, so equal keys keep their order.
  const entries = [...picked];
  const top = entries
    .map((entry, i) => [entry, i] as const)
    .sort(([a, i], [b, j]) => -tupleCompare([a[1][0], a[0]], [b[1][0], b[0]]) || i - j)
    .slice(0, PAGE_LIMIT)
    .map(([entry]) => entry);
  const rowids = top.map(([, [, , rowid]]) => rowid);
  const details = new Map<unknown, [unknown, unknown, unknown]>();
  for (const [rowid, title, text, shelved] of all(db, `SELECT m.rowid, s.title, m.content, ${archived} ${from} WHERE m.rowid IN (${rowids.map(() => "?").join(",")})`, rowids)) {
    details.set(rowid, [title, text, shelved]);
  }
  const results = [];
  for (const [sid, [timestamp, , rowid]] of top) {
    const row = details.get(rowid);
    if (row === undefined) continue;
    const [title, text, shelved] = row;
    const clean = squash(copyableText(text));
    const start = Math.max(0, pyFind(pyCasefold(clean), query) - 60);
    let snippet = (start ? "…" : "") + pySlice(clean, start, start + 220);
    if (start + 220 < pyLen(clean)) snippet += "…";
    results.push({ id: sid, title: copyableText(title) || "untitled", snippet, archived: truthy(shelved), at: timestamp });
  }
  return results;
}
