/** Static file serving for the web app and Android/Desktop downloads, with ETag, Range, and precompressed siblings. */
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { join, resolve } from "node:path";
import { BadRequestError } from "../errors.ts";
import { bareResponse, httpError, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { androidRelease, desktopRelease } from "./account.ts";
import mimetypes from "./mimetypes.json";

const IMMUTABLE = "public, max-age=31536000, immutable";
const HEAD_SCRIPTS = new Set(["theme.js", "early.js"]);
const CHECK_IN_BACKGROUND = "max-age=0, stale-while-revalidate=604800";
const TYPES: Record<string, string> = mimetypes.types;
const SUFFIXES: Record<string, string> = mimetypes.suffixes;

export function splitext(path: string): [string, string] {
  const sep = path.lastIndexOf("/"), dot = path.lastIndexOf(".");
  if (dot > sep) for (let i = sep + 1; i < dot; i++) if (path[i] !== ".") return [path.slice(0, dot), path.slice(dot)];
  return [path, ""];
}

export function guessType(path: string) {
  let [base, ext] = splitext(path);
  while (SUFFIXES[ext.toLowerCase()] !== undefined) [base, ext] = splitext(base + SUFFIXES[ext.toLowerCase()]);
  return TYPES[ext.toLowerCase()];
}

function httpDate(raw: string | null): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms / 1000;
}

type ETag = { weak: boolean; value: string };
const ETAG_LIST = /((W\/)?"([!\x23-\x7e\x80-\xff]+)")(?:\s*,\s*|$)|(.)/g;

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

function httpRange(raw: string | null): [bigint | null, bigint | null] {
  if (raw === null) return [null, null];
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match) throw new RangeError("range not in acceptable format");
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

function safeResolve(root: string, rel: string): string | null {
  const candidate = resolve(root, rel);
  try {
    const real = realpathSync(candidate);
    if (real !== root && !real.startsWith(`${root}/`)) return null;
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

const pathName = (rel: string) => rel.split("/").filter((part) => part && part !== ".").at(-1) ?? "";

export type StaticOptions = { webRoot: string; androidReleaseDir?: string; desktopReleaseDir?: string };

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
      if (rel.includes("\0")) throw new BadRequestError("invalid path");
      let path = safeResolve(root, rel);
      if (!path) {
        if (pathName(rel).includes(".")) throw httpError(404);
        path = `${root}/index.html`;
      }
      const parent = path.slice(0, path.lastIndexOf("/")) || "/", name = path.slice(path.lastIndexOf("/") + 1);
      const headers: Record<string, string> = {
        "Cache-Control": parent === `${root}/assets` ? IMMUTABLE : parent === root && HEAD_SCRIPTS.has(name) ? CHECK_IN_BACKGROUND : "no-cache",
      };
      if (name === "sw.js") headers["Service-Worker-Allowed"] = "/";
      return fileResponse(request, path, headers);
    },
  };
}
