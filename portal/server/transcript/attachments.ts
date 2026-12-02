/** attachments.py: durable mesh deliveries, scoped to the transcript that explicitly attached them. */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, statSync, unlinkSync, writeSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { shownFiles } from "./media.ts";
import {
  PyCrash, PyLibraryValueError, PyOSError, PyValueError, WORD_CLASS, get, isDict, isMapping, pyContains, pyJsonDumps, pyJsonLoads, pyLen, pySlice, strictBase64, truthy,
  type PyDict, type Row,
} from "./py.ts";

export const MAX_FILE = 25 * 1024 * 1024;
export const MAX_FILES = 32;
/** `^[\w.-]{1,120}$` used with fullmatch: no trailing newline. */
const SESSION = new RegExp(`^[${WORD_CLASS}.\\-]{1,120}$`, "u");
const BLOB_KEY = /^[a-f0-9]{64}\/[^/\\]+$/u;
const MAX_ENCODED = Math.floor((MAX_FILE + 2) / 3) * 4;

/** Windows drive as PureWindowsPath reads it: non-empty for `X:` and anything starting with two separators. */
function windowsDrive(raw: string) {
  const points = Array.from(raw.replaceAll("/", "\\"));
  return (points[0] === "\\" && points[1] === "\\") || points[1] === ":";
}

export function validPath(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw || pyLen(raw) > 4096 || Array.from(raw).some((c) => c.codePointAt(0)! < 32)) return false;
  // No device paths, UNC shares, traversal or NTFS alternate streams.
  if (raw.startsWith("\\\\") || raw.startsWith("//") || raw.replaceAll("\\", "/").split("/").includes("..")) return false;
  if (windowsDrive(raw)) return /^[A-Za-z]:[\\/]/.test(raw) && !pySlice(raw, 2).includes(":");
  return (raw.startsWith("/") || raw.startsWith("~/")) && !raw.includes(":");
}

/** A Python posix Path's parts: `//` collapses, `.` parts go, one leading `//` stays. */
function posixParts(path: string): { root: string; tail: string[] } {
  const root = path.startsWith("//") && !path.startsWith("///") ? "//" : path.startsWith("/") ? "/" : "";
  return { root, tail: path.split("/").filter((p) => p && p !== ".") };
}
const joinParts = ({ root, tail }: { root: string; tail: string[] }) => root + tail.join("/") || ".";

/** Path(raw).expanduser(), as text. */
function expandUser(raw: string, home: string) {
  const parts = posixParts(raw);
  if (parts.root || !parts.tail.length || !parts.tail[0]!.startsWith("~")) return joinParts(parts);
  if (parts.tail[0] !== "~") return joinParts(parts); // `~user`: these paths never reach here (validPath).
  const userHome = home.replace(/\/+$/, "") || "/";
  if (userHome.startsWith("~")) throw new PyCrash("Could not determine home directory.");
  const expanded = posixParts(userHome);
  return joinParts({ root: expanded.root, tail: [...expanded.tail, ...parts.tail.slice(1)] });
}

const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};
const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
const oserror = (error: unknown): never => {
  const e = error as NodeJS.ErrnoException;
  if (typeof e?.errno === "number") throw new PyOSError(Math.abs(e.errno), e.code ?? "");
  throw error;
};
const toBase64 = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");

/** read_attachment: read an explicit local delivery, never a symlink, device or unbounded stream.
 * `home` is what `~` means ($HOME, as Python reads it). */
export function readAttachment(raw: unknown, { home = process.env.HOME ?? homedir() }: { home?: string } = {}) {
  if (!validPath(raw)) throw new PyValueError("Invalid attachment path");
  const path = expandUser(raw, home);
  const parts = posixParts(path);
  const parents = parts.tail.map((_, i) => joinParts({ root: parts.root, tail: parts.tail.slice(0, parts.tail.length - 1 - i) }));
  if (!parts.root || [path, ...parents].some(isLink)) throw new PyValueError("Attachments must be regular local files, not links");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return oserror(error);
  }
  let data: Uint8Array;
  try {
    const info = fstatSync(fd);
    // Python's os.fdopen refuses a directory (IsADirectoryError) before the regular-file check.
    if (info.isDirectory()) throw new PyOSError(21, "EISDIR");
    if (!info.isFile() || info.size > MAX_FILE) throw new PyValueError("Attachments must be regular files under 25 MiB");
    data = readAll(fd, MAX_FILE + 1);
  } finally {
    closeSync(fd);
  }
  if (data.length > MAX_FILE) throw new PyValueError("Attachments must be under 25 MiB");
  return { path: raw, data: toBase64(data) };
}
function readAll(fd: number, limit: number) {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(1 << 20, limit - total));
    if (!chunk.length) break;
    let n: number;
    try {
      n = readSync(fd, chunk, 0, chunk.length, null);
    } catch (error) {
      return oserror(error);
    }
    if (!n) break;
    chunks.push(chunk.subarray(0, n));
    total += n;
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** decode_attachment: a delivered file's path and bytes. */
export function decodeAttachment(entry: unknown): [string, Uint8Array] {
  const path = isMapping(entry) ? get(entry, "path") : undefined;
  if (!isMapping(entry) || !validPath(path)) throw new PyValueError("Invalid attachment path");
  const encoded = get(entry, "data");
  if (typeof encoded !== "string" || pyLen(encoded) > MAX_ENCODED) throw new PyValueError("Attachments must be under 25 MiB");
  const data = strictBase64(encoded);
  if (data === null) throw new PyValueError("Invalid attachment data");
  if (data.length > MAX_FILE) throw new PyValueError("Attachments must be under 25 MiB");
  return [path, data];
}

/** os.path.realpath(path) without strict: links resolved as far as the path exists. */
export function realpath(filename: string, cwd = process.cwd()) {
  const rest = filename.split("/").reverse() as (string | null)[];
  let partCount = rest.length;
  let path = filename.startsWith("/") ? "/" : cwd;
  const seen = new Map<string, string | null>();
  while (partCount) {
    const name = rest.pop()!;
    if (name === null) {
      seen.set(rest.pop()!, path);
      continue;
    }
    partCount -= 1;
    if (!name || name === ".") continue;
    if (name === "..") {
      path = path.slice(0, path.lastIndexOf("/")) || "/";
      continue;
    }
    const next = path === "/" ? path + name : `${path}/${name}`;
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        path = next;
        continue;
      }
      if (seen.has(next)) {
        const known = seen.get(next)!;
        path = known ?? next;
        continue;
      }
      target = readlinkSync(next);
    } catch {
      path = next;
      continue;
    }
    if (target.startsWith("/")) path = "/";
    seen.set(next, null);
    rest.push(next, null);
    const parts = target.split("/").reverse();
    rest.push(...parts);
    partCount += parts.length;
  }
  return path;
}

/** Path.mkdir(mode, parents, exist_ok): parents get the default mode, the last one `mode`. */
function mkdir(path: string, { mode, parents }: { mode: number; parents: boolean }) {
  try {
    mkdirSync(path, { mode });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && parents && path !== "/") {
      mkdir(path.slice(0, path.lastIndexOf("/")) || "/", { mode: 0o777, parents: true });
      mkdir(path, { mode, parents: false });
    } else if (!isDir(path)) {
      oserror(error);
    }
  }
}

/** The JSON view kept per session: `{opened?, files: {raw path: blob key}}`, as Python reads it (Maps). */
type View = PyDict | unknown;

/** Attachments: the per-session views and the file blobs they point at. `token` names temp files. */
export class Attachments {
  readonly root: string;
  constructor(root: string, private readonly token: () => string = () => randomBytes(8).toString("hex")) {
    this.root = realpath(normalized(root));
    mkdir(this.root, { mode: 0o700, parents: true });
  }

  private key(session: unknown) {
    if (typeof session !== "string") throw new PyCrash("expected string");
    if (!SESSION.test(session)) throw new PyValueError("Invalid attachment session");
    return `${this.root}/${createHash("sha256").update(session, "utf8").digest("hex")}.json`;
  }

  view(session: unknown): View {
    // Python's view() catches ValueError around the key too, so a bad session id reads as an empty view.
    let path: string;
    try {
      path = this.key(session);
    } catch (error) {
      if (error instanceof PyValueError) return new Map([["files", new Map()]]);
      throw error;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map([["files", new Map()]]);
      return oserror(error);
    }
    try {
      return pyJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n?/g, "\n"));
    } catch (error) {
      // A ValueError (bad JSON or bad UTF-8, which is one too) reads as an empty view.
      if (error instanceof PyValueError || error instanceof TypeError) return new Map([["files", new Map()]]);
      throw error;
    }
  }

  /** sessions(): every attached session's `opened` record that has files, in directory order. */
  sessions(): unknown[] {
    const out: unknown[] = [];
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".json")) continue;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(`${this.root}/${name}`)).replace(/\r\n?/g, "\n");
      } catch (error) {
        if (error instanceof TypeError) throw new PyLibraryValueError("invalid utf-8");
        return oserror(error);
      }
      const view = pyJsonLoads(text);
      const opened = get(view, "opened");
      const record = truthy(opened) ? opened : new Map();
      if (truthy(get(record, "session")) && truthy(get(view, "files"))) out.push(record);
    }
    return out;
  }

  private write(path: string, data: string | Uint8Array) {
    const temp = `${path}.${this.token()}`;
    try {
      const fd = (() => {
        try {
          return openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666);
        } catch (error) {
          return oserror(error);
        }
      })();
      try {
        if (typeof data === "string") writeSync(fd, data);
        else writeSync(fd, data);
      } finally {
        closeSync(fd);
      }
      chmodSync(temp, 0o600);
      renameSync(temp, path);
    } finally {
      try {
        unlinkSync(temp);
      } catch (error) {
        // Gone already: it was renamed into place (unlink(missing_ok=True)).
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") oserror(error);
      }
    }
  }

  /** save: record what a session opened and/or one delivered file (only one its transcript shows). */
  save(session: unknown, opened: Row | null = null, entry: unknown = null) {
    let view = this.view(session);
    if (opened !== null) {
      const before = get(view, "opened");
      let next: Row = opened;
      if (!Object.hasOwn(opened, "archived") && pyContains(truthy(before) ? before : new Map(), "archived")) next = { ...opened, archived: itemOf(itemOf(view, "opened"), "archived") };
      view = setItem(view, "opened", next);
    }
    if (entry !== null) {
      const [raw, data] = decodeAttachment(entry);
      const was = get(view, "opened");
      const messages = get(truthy(was) ? was : new Map(), "messages");
      const allowed = shownFiles(truthy(messages) ? messages : []);
      if (!allowed.has(raw)) throw new PyValueError("That file wasn't attached in this chat");
      const base = windowsName(raw).replace(new RegExp(`[^${WORD_CLASS}. \\-]`, "gu"), "_");
      const name = pySlice(base, 0, 160) || "file";
      const key = `${createHash("sha256").update(data).digest("hex")}/${name}`;
      mkdir(`${this.root}/${key.slice(0, 64)}`, { mode: 0o700, parents: false });
      this.write(`${this.root}/${key}`, data);
      const files = itemOf(view, "files");
      setItem(files, raw, key);
    }
    this.write(this.key(session), pyJsonDumps(view));
  }

  /** file: the stored copy of a path this session's transcript shows, or null. */
  file(session: unknown, raw: unknown) {
    const view = this.view(session);
    const files = getOr(view, "files", new Map());
    if (Array.isArray(raw) || isMapping(raw)) throw new PyCrash("unhashable type");
    // A JSON view's keys are all str, so any other key finds nothing.
    const key = typeof raw === "string" ? get(files, raw) : (get(files, ""), null);
    const opened = get(view, "opened");
    const messages = get(truthy(opened) ? opened : new Map(), "messages");
    if (!pyContains(shownFiles(truthy(messages) ? messages : []), raw)) return null;
    return this.blob(key);
  }

  /** delivered: the stored copies for this session (a set of paths). */
  delivered(session: unknown) {
    const files = getOr(this.view(session), "files", new Map());
    const values = files instanceof Map ? [...files.values()] : isMapping(files) ? Object.values(files) : (() => {
      throw new PyCrash("no values()");
    })();
    return new Set(values.map((key) => this.blob(key)).filter((p): p is string => p !== null));
  }

  private blob(key: unknown) {
    if (typeof key !== "string" || !BLOB_KEY.test(key)) return null;
    const path = `${this.root}/${key}`;
    return isFile(path) && !isLink(path) ? normalized(path) : null;
  }
}

/** str(Path(text)): `.` parts and doubled slashes go. */
const normalized = (path: string) => joinParts(posixParts(path));
/** PureWindowsPath(raw).name for a valid path. */
function windowsName(raw: string) {
  const text = raw.replaceAll("/", "\\");
  const rest = windowsDrive(raw) ? pySlice(text, 2) : text;
  return rest.split("\\").filter((p) => p && p !== ".").at(-1) ?? "";
}
function getOr(view: unknown, key: string, fallback: unknown) {
  if (view instanceof Map) return view.has(key) ? view.get(key) : fallback;
  if (isDict(view)) return Object.hasOwn(view, key) ? view[key] : fallback;
  throw new PyCrash("not a dict");
}
function itemOf(view: unknown, key: string) {
  if (view instanceof Map && view.has(key)) return view.get(key);
  if (isDict(view) && Object.hasOwn(view, key)) return view[key];
  throw new PyCrash(`KeyError ${key}`);
}
function setItem(target: unknown, key: string, value: unknown) {
  if (target instanceof Map) target.set(key, value);
  else if (isDict(target)) target[key] = value;
  else throw new PyCrash("item assignment");
  return target;
}
