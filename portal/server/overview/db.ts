/** Read-only SQLite and paths the way the Python overview sees them.
 *
 * Python opens `file:<path>?mode=ro` as a URI with a 10 s busy timeout; so does `connectRo`, so SQLite
 * parses the same string the same way. Values come back as Python's sqlite3 gives them: INTEGER is an
 * int, REAL a float (a whole one is a PyFloat so it prints `4.0`), BLOB bytes, and TEXT that isn't
 * valid UTF-8 fails the query with Python's message instead of decoding with U+FFFD.
 */
import { Database, constants, type SQLiteError } from "bun:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { PyCrash, PyFloat } from "../transcript/py.ts";

/** An sqlite3 error, named after the class Python raises for its result code. */
export class SqliteError extends Error {
  /** The rows a cursor had already yielded when reading failed. */
  before: unknown[][] = [];
  constructor(readonly type: string, message: string) {
    super(message);
  }
}
const OPERATIONAL = new Set([1, 3, 4, 5, 6, 8, 9, 10, 13, 14, 15, 16, 17]);
function errorClass(code: number) {
  if (OPERATIONAL.has(code)) return "OperationalError";
  if (code === 19 || code === 20) return "IntegrityError";
  if (code === 21 || code === 25) return "InterfaceError";
  if (code === 2 || code === 12) return "InternalError";
  if (code === 18) return "DataError";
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

/** connect_ro / offline._query's connection: `file:<path>?mode=ro`, timeout=10. */
export function connectRo(path: string): Database {
  return sqlite(() => {
    // Python's flags: read-write, create and URI; `mode=ro` in the URI is what makes it read-only.
    const db = new Database(`file:${path}?mode=ro`, (constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI) as never);
    db.run("PRAGMA busy_timeout = 10000");
    return db;
  });
}

function asPython(value: unknown): unknown {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  if (typeof value === "number") return Number.isInteger(value) ? new PyFloat(value) : value;
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  return value;
}

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenient = new TextDecoder("utf-8", { ignoreBOM: true });

/** Python fails a row whose TEXT isn't UTF-8; bun:sqlite decodes it with U+FFFD. Read such a result
 * again as bytes and raise what Python raises for the first bad value (its text is cut at a NUL). */
function checkText(db: Database, text: string, params: unknown[], names: string[], raw: unknown[][]) {
  const columns = names.map((_, i) => `c${i}`);
  const bytes = db.query(`WITH q(${columns.join(", ")}) AS (${text}) SELECT ${columns.map((c) => `CAST(${c} AS BLOB)`).join(", ")} FROM q`).values(...(params as never[]));
  raw.forEach((row, r) => row.forEach((value, c) => {
    if (typeof value !== "string" || !value.includes("\ufffd")) return;
    const data = bytes[r]![c] as Uint8Array;
    try {
      strict.decode(data);
    } catch {
      const end = data.indexOf(0);
      const error = new SqliteError("OperationalError", `Could not decode to UTF-8 column '${names[c]}' with text '${lenient.decode(end < 0 ? data : data.subarray(0, end))}'`);
      error.before = raw.slice(0, r).map((row) => row.map(asPython));
      throw error;
    }
  }));
}
const bind = (params: unknown[]) => params.map((p) => (p instanceof PyFloat ? p.value : p));

/** cursor.execute(sql, params).fetchall() */
export function rows(db: Database, text: string, params: unknown[] = []): unknown[][] {
  return sqlite(() => {
    const statement = db.query(text);
    statement.safeIntegers(true);
    const raw = statement.values(...(bind(params) as never[])) as unknown[][];
    if (raw.some((row) => row.some((v) => typeof v === "string" && v.includes("\ufffd")))) checkText(db, text, bind(params), statement.columnNames, raw);
    return raw.map((row) => row.map(asPython));
  });
}

// pathlib.PurePosixPath, as strings.
/** str(Path(text)): repeated and trailing slashes and `.` parts go, `..` stays, two leading slashes stay. */
export function pyPath(text: string): string {
  const root = text.startsWith("//") && !text.startsWith("///") ? "//" : text.startsWith("/") ? "/" : "";
  const parts = text.split("/").filter((p) => p && p !== ".");
  return root + parts.join("/") || ".";
}
/** Path(base) / name */
export function joinPath(base: string, name: string): string {
  if (name.startsWith("/")) return pyPath(name);
  const b = pyPath(base);
  return b === "." ? pyPath(name) : pyPath(`${b}/${name}`);
}
/** Path(text).parent */
export function parentPath(text: string): string {
  const p = pyPath(text);
  const root = p.startsWith("//") && !p.startsWith("///") ? "//" : p.startsWith("/") ? "/" : "";
  const parts = p.slice(root.length).split("/").filter(Boolean);
  if (!parts.length) return p;
  return root + parts.slice(0, -1).join("/") || ".";
}
/** str(raw) for the home values Python wraps in Path(str(raw)). */
export function pathText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(value);
  if (value instanceof PyFloat) return `${value.value}.0`;
  throw new PyCrash("argument should be a str or an os.PathLike object");
}
/** Path(value) for a value that must already be a str. */
export function mustPath(value: unknown): string {
  if (typeof value !== "string") throw new PyCrash("argument should be a str or an os.PathLike object");
  return value;
}

const stat = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};
/** Path.is_file() / Path.is_dir(): False for anything stat can't reach. */
export const isFile = (path: string) => stat(path)?.isFile() ?? false;
export const isDir = (path: string) => stat(path)?.isDirectory() ?? false;
/** Path.iterdir(), names only. */
export const listDir = (path: string) => readdirSync(path);

/** An OSError from reading a file. */
export class FileError extends Error {}
/** Path.read_text(errors="replace"): UTF-8 with U+FFFD, newlines translated as text mode does. */
export function readText(path: string): string {
  if (path.includes("\0")) throw new FileError("embedded null byte");
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (error) {
    throw new FileError((error as Error).message);
  }
  return lenient.decode(data).replace(/\r\n?/g, "\n");
}
