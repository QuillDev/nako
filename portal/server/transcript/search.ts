/** Read-only message search over a local SQLite state.db (used when agent is offline). */
import { Database, type SQLiteError } from "bun:sqlite";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { squash, trimLines } from "../errors.ts";

const HIDDEN_LINE = /^\s*(?:SECRET|MEDIA):/i;
export const PAGE_LIMIT = 20;

export function copyableText(text: unknown): string {
  if (typeof text !== "string" || !text) return "";
  return trimLines(text).filter((line) => !HIDDEN_LINE.test(line)).join("\n").trim();
}

export class OperationalError extends Error {}
const OPERATIONAL = new Set([1, 3, 4, 5, 6, 8, 9, 10, 13, 14, 15, 16, 17]);
function sql<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const errno = (error as SQLiteError).errno;
    if (typeof errno === "number" && OPERATIONAL.has(errno & 0xff)) throw new OperationalError((error as Error).message);
    throw error;
  }
}

type Row = unknown[];
const all = (db: Database, text: string, params: unknown[] = []) => sql(() => db.query(text).values(...(params as never[])) as Row[]);

function ftsIsComplete(db: Database): boolean {
  if (!all(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='state_meta'").length) return true;
  for (const [key, value] of all(db, "SELECT key, value FROM state_meta WHERE key IN ('fts_stale', 'fts_rebuild_high_water')")) {
    if (key === "fts_stale") return false;
    if (value !== null) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) return false;
    }
  }
  return true;
}

function trigramStatus(db: Database, ftsComplete: boolean): [boolean, boolean] {
  if (!ftsComplete) return [false, false];
  const row = all(db, "SELECT sql FROM sqlite_master WHERE name='messages_fts_trigram'")[0];
  if (!row || typeof row[0] !== "string") return [false, false];
  const ddl = squash(row[0].toLowerCase());
  if (!ddl.includes("fts5") || !ddl.includes("trigram") || ddl.includes("case_sensitive 1") || ddl.includes("case_sensitive=1")) return [false, false];
  return [true, all(db, "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='messages_fts_trigram_insert'").length > 0];
}

const DELEGATE_OR_INVALID_CONFIG = "s.model_config IS NOT NULL AND CASE WHEN json_valid(s.model_config) THEN json_extract(s.model_config, '$._delegate_from') IS NOT NULL ELSE 1 END";

function hasExcludedDelegates(db: Database, sessionColumns: Set<unknown>): boolean {
  if (!sessionColumns.has("model_config")) return false;
  try {
    return all(db, `SELECT 1 FROM sessions s WHERE s.source='portal' AND s.ended_at IS NULL AND ${DELEGATE_OR_INVALID_CONFIG} LIMIT 1`).length > 0;
  } catch (error) {
    if (error instanceof OperationalError) return true;
    throw error;
  }
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : 1;
  return String(a).localeCompare(String(b));
}

function tupleCompare(x: unknown[], y: unknown[]): number {
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = compareValues(x[i], y[i]);
    if (d) return d;
  }
  return x.length - y.length;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

export function searchSessions(home: string, rawQueryText: string) {
  const rawQuery = rawQueryText.trim();
  const query = rawQuery.toLowerCase();
  const state = join(home, "state.db");
  if (Array.from(query).length < 2 || !isFile(state)) return [];
  const db = new Database(realpathSync(state), { readonly: true });
  try {
    sql(() => db.run("PRAGMA busy_timeout = 10000"));
    return runSearch(db, rawQuery, query);
  } finally {
    db.close();
  }
}

function runSearch(db: Database, rawQuery: string, query: string) {
  const columns = new Set(all(db, "PRAGMA table_info(messages)").map((r) => r[1]));
  const sessionColumns = new Set(all(db, "PRAGMA table_info(sessions)").map((r) => r[1]));
  if (!columns.size || !sessionColumns.size) return [];
  const multiline = /[\r\n]/.test(query);

  function matchesVisible(text: unknown): boolean {
    if (typeof text !== "string" || !text) return false;
    if (multiline) return copyableText(text).toLowerCase().includes(query);
    const folded = text.toLowerCase();
    if (!folded.includes(query)) return false;
    if (!folded.includes("secret:") && !folded.includes("media:")) return true;
    return copyableText(text).toLowerCase().includes(query);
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
    const visible = all(db, `SELECT m.rowid, m.content ${from} WHERE ${where}${extra}`, params)
      .filter(([, content]) => matchesVisible(content))
      .map(([rowid]) => rowid);
    if (!visible.length) return;
    const rows = all(
      db,
      `SELECT s.id, m.id, m.rowid, ${at} ${from} WHERE ${where}${extra} AND +m.rowid IN (SELECT value FROM json_each(?))${order}`,
      [...params, JSON.stringify(visible)],
    );
    const count = new Set<unknown>();
    for (const [sid, mid, rowid, timestamp] of rows) {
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
  if (Array.from(rawQuery).length >= 3 && !multiline && !query.includes("\0") && trigramOk) {
    if (tryCollect(" AND m.id IN (SELECT rowid FROM messages_fts_trigram WHERE messages_fts_trigram MATCH ?)", [`content : "${query.replaceAll('"', '""')}"`])) {
      trigramComplete = trigramAuthoritative;
    }
  }
  if (trigramComplete && hasExcludedDelegates(db, sessionColumns)) {
    if (!tryCollect(` AND ${DELEGATE_OR_INVALID_CONFIG}`)) trigramComplete = false;
  }
  if (!trigramComplete) {
    if (ftsComplete && picked.size < PAGE_LIMIT && !query.includes("\0") && all(db, "SELECT 1 FROM sqlite_master WHERE name='messages_fts'").length) {
      tryCollect(" AND m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)", [`"${query.replaceAll('"', '""')}"`]);
    }
    if (picked.size < PAGE_LIMIT) collect("");
  }
  if (!picked.size) return [];

  const top = [...picked]
    .sort((a, b) => -tupleCompare([a[1][0], a[0]], [b[1][0], b[0]]))
    .slice(0, PAGE_LIMIT);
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
    const idx = clean.toLowerCase().indexOf(query);
    const start = Math.max(0, idx - 60);
    const chars = Array.from(clean);
    let snippet = (start ? "…" : "") + chars.slice(start, start + 220).join("");
    if (start + 220 < chars.length) snippet += "…";
    results.push({ id: sid, title: copyableText(title) || "untitled", snippet, archived: Boolean(shelved), at: timestamp });
  }
  return results;
}
