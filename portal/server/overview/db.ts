/** Read-only SQLite and filesystem helpers for overview and offline reads. */
import { Database, type SQLiteError } from "bun:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export class SqliteError extends Error {
  constructor(readonly type: string, message: string) {
    super(message);
  }
}

const OPERATIONAL = new Set([1, 3, 4, 5, 6, 8, 9, 10, 13, 14, 15, 16, 17]);
function errorClass(code: number) {
  if (OPERATIONAL.has(code)) return "OperationalError";
  if (code === 19 || code === 20) return "IntegrityError";
  return "DatabaseError";
}

function sqlite<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const errno = (error as SQLiteError).errno;
    if (typeof errno === "number") throw new SqliteError(errorClass(errno & 0xff), (error as Error).message);
    throw error;
  }
}

export function connectRo(path: string): Database {
  return sqlite(() => {
    const db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 10000");
    return db;
  });
}

export function rows(db: Database, text: string, params: unknown[] = []): unknown[][] {
  return sqlite(() => db.query(text).values(...(params as never[])) as unknown[][]);
}

export const joinPath = (base: string, name: string) => join(base, name);
export const parentPath = (text: string) => dirname(text);

const stat = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};
export const isFile = (path: string) => stat(path)?.isFile() ?? false;
export const isDir = (path: string) => stat(path)?.isDirectory() ?? false;
export const listDir = (path: string) => readdirSync(path);

export class FileError extends Error {}
export function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  } catch (error) {
    throw new FileError((error as Error).message);
  }
}
