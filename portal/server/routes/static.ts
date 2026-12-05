/**
 * The web app's files and the app downloads (`/{path}`, `/android/nako.apk`, `/desktop/{file}`),
 * answering as server.py's handlers and aiohttp's `FileResponse` do: type by Python's mimetypes table,
 * ETag and Last-Modified from the file's stat, conditional requests, one byte range, and a `.br` or
 * `.gz` sibling for a client that accepts it.
 */
import { closeSync, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { PyValueError } from "../pyjson.ts";
import { bareResponse, DropConnection, httpError, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { androidRelease, desktopRelease } from "./account.ts";
import mimetypes from "./mimetypes.json";

const IMMUTABLE = "public, max-age=31536000, immutable";
const HEAD_SCRIPTS = new Set(["theme.js", "early.js"]);
const CHECK_IN_BACKGROUND = "max-age=0, stale-while-revalidate=604800";
const TYPES: Record<string, string> = mimetypes.types;
const SUFFIXES: Record<string, string> = mimetypes.suffixes;

/** `posixpath.splitext` */
export function splitext(path: string): [string, string] {
  const sep = path.lastIndexOf("/"), dot = path.lastIndexOf(".");
  if (dot > sep) for (let i = sep + 1; i < dot; i++) if (path[i] !== ".") return [path.slice(0, dot), path.slice(dot)];
  return [path, ""];
}

/** `mimetypes.MimeTypes().guess_file_type(path)[0]`, with aiohttp's additions and no encodings. */
export function guessType(path: string) {
  let [base, ext] = splitext(path);
  while (SUFFIXES[ext.toLowerCase()] !== undefined) [base, ext] = splitext(base + SUFFIXES[ext.toLowerCase()]);
  return TYPES[ext.toLowerCase()];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec", "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const INT32 = 2n ** 31n;

/** Python's `int(text)` for the plain forms a date carries; null where it raises ValueError. */
function pyInt(text: string) {
  return /^[+-]?\d+(_\d+)*$/.test(text) ? BigInt(text.replaceAll("_", "")) : null;
}

/** `email.utils.parsedate` (the zone is dropped). */
function parsedate(raw: string): bigint[] | null {
  let data = raw.split(/\s+/).filter(Boolean);
  if (!data.length) return null;
  if (data[0]!.endsWith(",") || DAYS.includes(data[0]!.toLowerCase())) data.shift();
  else if (data[0]!.includes(",")) data[0] = data[0]!.slice(data[0]!.lastIndexOf(",") + 1);
  if (data.length === 3) {
    const stuff = data[0]!.split("-");
    if (stuff.length === 3) data = [...stuff, ...data.slice(1)];
  }
  if (data.length === 4) {
    const s = data[3]!;
    let i = s.indexOf("+");
    if (i === -1) i = s.indexOf("-");
    if (i > 0) data.splice(3, 1, s.slice(0, i), s.slice(i));
    else data.push("");
  }
  if (data.length < 5) return null;
  let [dd, mm, yy, tm] = data as [string, string, string, string, string];
  if (!(dd && mm && yy)) return null;
  mm = mm.toLowerCase();
  if (!MONTHS.includes(mm)) {
    [dd, mm] = [mm, dd.toLowerCase()];
    if (!MONTHS.includes(mm)) return null;
  }
  let month = MONTHS.indexOf(mm) + 1;
  if (month > 12) month -= 12;
  if (dd.endsWith(",")) dd = dd.slice(0, -1);
  if (yy.indexOf(":") > 0) [yy, tm] = [tm, yy];
  if (yy.endsWith(",")) {
    yy = yy.slice(0, -1);
    if (!yy) return null;
  }
  if (!/^\d/.test(yy)) yy = data[4]!;
  if (tm.endsWith(",")) tm = tm.slice(0, -1);
  let parts = tm.split(":");
  if (parts.length === 2) parts.push("0");
  else if (parts.length === 1 && parts[0]!.includes(".")) {
    parts = parts[0]!.split(".");
    if (parts.length === 2) parts.push("0");
    else if (parts.length !== 3) return null;
  } else if (parts.length !== 3) return null;
  const numbers = [yy, dd, ...parts].map(pyInt);
  if (numbers.some((n) => n === null)) return null;
  let [year, day, hour, minute, second] = numbers as bigint[];
  if (year! < 100n) year! += year! > 68n ? 1900n : 2000n;
  return [year!, BigInt(month), day!, hour!, minute!, second!];
}

/** `aiohttp.helpers.parse_http_date(...).timestamp()`, or null. A field past a C int is an OverflowError: a 500. */
function httpDate(raw: string | null) {
  if (raw === null) return null;
  const t = parsedate(raw);
  if (!t) return null;
  if (t.some((n) => n >= INT32 || n < -INT32)) throw new DropConnection("signed integer is greater than maximum");
  const [year, month, day, hour, minute, second] = t.map(Number) as [number, number, number, number, number, number];
  const days = new Date(Date.UTC(2000, month, 0)).getUTCDate() - (month === 2 && !(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 1 : 0);
  if (year < 1 || year > 9999 || day < 1 || day > days || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime() / 1000;
}

type ETag = { weak: boolean; value: string };
const ETAG_LIST = /((W\/)?"([!\x23-\x7e\x80-\xff]+)")(?:\s*,\s*|$)|(.)/g;

/** `request.if_match` / `request.if_none_match`: null when absent or empty. */
function etags(raw: string | null): ETag[] | null {
  if (!raw) return null;
  if (raw === "*") return [{ weak: false, value: "*" }];
  const out: ETag[] = [];
  for (const match of raw.matchAll(ETAG_LIST)) {
    if (match[4] !== undefined) break;
    out.push({ weak: match[2] !== undefined, value: match[3]! });
  }
  return out;
}

function etagMatch(value: string, list: ETag[], weak: boolean) {
  if (list.length === 1 && list[0]!.value === "*") return true;
  return list.some((etag) => etag.value === value && (weak || !etag.weak));
}

/** `request.http_range` as (start, stop); throws where it raises ValueError (a 416). */
function httpRange(raw: string | null): [bigint | null, bigint | null] {
  if (raw === null) return [null, null];
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match) throw new RangeError("range not in acceptable format");
  // int() refuses more than 4,300 digits with a ValueError.
  if (match[1]!.length > 4300 || match[2]!.length > 4300) throw new RangeError("too many digits");
  let start = match[1] ? BigInt(match[1]) : null;
  let end = match[2] ? BigInt(match[2]) : null;
  if (start === null && end !== null) [start, end] = [-end, null];
  if (start !== null && end !== null) {
    end += 1n;
    if (start >= end) throw new RangeError("start cannot be after end");
  }
  if (start === null && end === null) throw new RangeError("No start or end of range specified");
  return [start, end];
}

const httpTime = (seconds: number) => new Date(Math.ceil(seconds) * 1000).toUTCString();
const mtimeOf = (st: BigIntStats) => Number(st.mtimeNs / 1_000_000_000n) + Number(st.mtimeNs % 1_000_000_000n) * 1e-9;

function readRange(fd: number, start: number, count: number) {
  const out = new Uint8Array(count);
  let done = 0;
  while (done < count) {
    const n = readSync(fd, out, done, count - done, start + done);
    if (n <= 0) break;
    done += n;
  }
  return out.subarray(0, done);
}

/** `web.FileResponse(path, headers=headers)` as aiohttp prepares it for this request. */
export function fileResponse(request: Request, path: string, headers: Record<string, string>) {
  const accept = (request.headers.get("Accept-Encoding") ?? "").toLowerCase();
  let file = path, encoding: string | null = null, st: BigIntStats;
  try {
    for (const [ext, name] of [[".br", "br"], [".gz", "gzip"]] as const) {
      if (!accept.includes(name)) continue;
      try {
        const sibling = lstatSync(path + ext, { bigint: true });
        if (sibling.isFile()) [file, encoding, st] = [path + ext, name, sibling];
      } catch {
        // no usable sibling
      }
      if (encoding) break;
    }
    if (!encoding) {
      st = statSync(path, { bigint: true });
      if (!st.isFile()) return bareResponse(request, 403, headers);
    }
  } catch (error) {
    return bareResponse(request, (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EPERM" ? 403 : 404, headers);
  }
  const etagOf = (s: BigIntStats) => `${s.mtimeNs.toString(16)}-${s.size.toString(16)}`;
  const ifMatch = etags(request.headers.get("If-Match"));
  if (ifMatch !== null && !etagMatch(etagOf(st!), ifMatch, false)) return new Response(null, { status: 412, headers: { ...headers, "Content-Length": "0" } });
  const unmodified = httpDate(request.headers.get("If-Unmodified-Since"));
  if (unmodified !== null && ifMatch === null && mtimeOf(st!) > unmodified) return new Response(null, { status: 412, headers: { ...headers, "Content-Length": "0" } });
  const notModified = () => new Response(null, { status: 304, headers: { ...headers, ETag: `"${etagOf(st!)}"`, "Last-Modified": httpTime(mtimeOf(st!)) } });
  const ifNoneMatch = etags(request.headers.get("If-None-Match"));
  if (ifNoneMatch !== null && etagMatch(etagOf(st!), ifNoneMatch, true)) return notModified();
  const modified = httpDate(request.headers.get("If-Modified-Since"));
  if (modified !== null && ifNoneMatch === null && mtimeOf(st!) <= modified) return notModified();

  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    return bareResponse(request, (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EPERM" ? 403 : 404, headers);
  }
  try {
    st = fstatSync(fd, { bigint: true });
    const size = st.size, mtime = mtimeOf(st);
    let status = 200, start: bigint | null = null, count = size;
    const ifRange = httpDate(request.headers.get("If-Range"));
    if (ifRange === null || mtime <= ifRange) {
      let end: bigint | null;
      try {
        [start, end] = httpRange(request.headers.get("Range"));
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return bareResponse(request, 416, { ...headers, "Content-Range": `bytes */${size}` });
      }
      if (start !== null) {
        if (start < 0n && end === null) {
          start += size;
          if (start < 0n) start = 0n;
          count = size - start;
        } else count = (end !== null && end < size ? end : size) - start;
        if (start >= size) return bareResponse(request, 416, { ...headers, "Content-Range": `bytes */${size}` });
        status = 206;
      }
    }
    const out: Record<string, string> = { ...headers };
    if (!Object.keys(out).some((name) => name.toLowerCase() === "content-type")) out["Content-Type"] = guessType(path) ?? "application/octet-stream";
    if (encoding) Object.assign(out, { "Content-Encoding": encoding, Vary: "Accept-Encoding" });
    Object.assign(out, { ETag: `"${etagOf(st)}"`, "Last-Modified": httpTime(mtime), "Content-Length": String(count), "Accept-Ranges": "bytes" });
    if (status === 206) out["Content-Range"] = `bytes ${start}-${start! + count - 1n}/${size}`;
    if (count === 0n || request.method === "HEAD") return new Response(null, { status, headers: out });
    return new Response(readRange(fd, Number(start ?? 0n), Number(count)), { status, headers: out });
  } finally {
    closeSync(fd);
  }
}

/** `os.path.realpath(path)` (not strict): symlinks followed, missing parts kept as written. */
function realpath(path: string) {
  const rest = path.split("/").reverse();
  let resolved = "/";
  const seen = new Map<string, string | null>();
  let pending = rest.length;
  const stack: (string | null)[] = rest;
  while (pending) {
    const name = stack.pop();
    if (name === null) {
      seen.set(stack.pop()!, resolved);
      continue;
    }
    pending--;
    if (!name || name === ".") continue;
    if (name === "..") {
      resolved = resolved.slice(0, resolved.lastIndexOf("/")) || "/";
      continue;
    }
    const next = resolved === "/" ? `/${name}` : `${resolved}/${name}`;
    let target: string;
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        resolved = next;
        continue;
      }
      if (seen.has(next)) {
        const known = seen.get(next);
        resolved = known ?? next;
        continue;
      }
      target = readlinkSync(next);
    } catch {
      resolved = next;
      continue;
    }
    if (target.startsWith("/")) resolved = "/";
    seen.set(next, null);
    stack.push(next, null);
    const parts = target.split("/").reverse();
    stack.push(...parts);
    pending += parts.length;
  }
  return resolved;
}

function isFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `Path(rel).name` */
const pathName = (rel: string) => rel.split("/").filter((part) => part && part !== ".").at(-1) ?? "";

export type StaticOptions = { webRoot: string; androidReleaseDir?: string; desktopReleaseDir?: string };

/** The three file routes. `/{path:.*}` matches everything, so it goes last in the route map. */
export function staticRoutes(store: Store, origin: Origin, options: StaticOptions): Record<string, Handler> {
  const root = realpathSync(options.webRoot);
  const { androidReleaseDir, desktopReleaseDir } = options;
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const noStore = (type: string) => ({ "Content-Type": type, "Cache-Control": "no-store" });

  return {
    "GET /android/nako.apk": (request) => {
      requireLogin(store, request, cookie);
      if (!androidRelease(androidReleaseDir)) throw httpError(404);
      return fileResponse(request, join(androidReleaseDir!, "nako.apk"), noStore("application/vnd.android.package-archive"));
    },
    "GET /desktop/{file}": (request, { file }) => {
      requireLogin(store, request, cookie);
      const release = desktopRelease(desktopReleaseDir);
      if (!release || ![...release.files.values()].some(([name]) => name === file)) throw httpError(404);
      return fileResponse(request, join(desktopReleaseDir!, file!), noStore("application/octet-stream"));
    },
    "GET /{path:.*}": (request, { path: matched }) => {
      const rel = matched || "index.html";
      if (rel.includes("\0")) throw new PyValueError("lstat: embedded null character in path");
      let path = realpath(rel.startsWith("/") ? rel : `${root}/${rel}`);
      if (!(path === root || path.startsWith(`${root}/`)) || !isFile(path)) {
        if (pathName(rel).includes(".")) throw httpError(404);
        path = `${root}/index.html`;
      }
      const parent = path.slice(0, path.lastIndexOf("/")) || "/", name = path.slice(path.lastIndexOf("/") + 1);
      const headers: Record<string, string> = { "Cache-Control": parent === `${root}/assets` ? IMMUTABLE : parent === root && HEAD_SCRIPTS.has(name) ? CHECK_IN_BACKGROUND : "no-cache" };
      if (name === "sw.js") headers["Service-Worker-Allowed"] = "/";
      return fileResponse(request, path, headers);
    },
  };
}
