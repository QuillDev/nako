/**
 * How the Python portal answers, for routes served natively here: aiohttp's `json_response`,
 * the `_guard` middleware (origin check, error mapping) and `_secure` headers, aiohttp's own
 * error pages, request bodies as `request.json()` reads them, and cookies as `set_cookie` writes them.
 */
import { isIPv4, isIPv6 } from "node:net";
import { constants, gunzipSync, inflateRawSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { LinkConnectionError } from "../../agent/src/transports/portal-peer.ts";
import { loadsBody, PyValueError, type PyValue } from "./pyjson.ts";
import { pyJson } from "./store/python.ts";

/** aiohttp's client_max_size for the public app. */
export const MAX_BODY = 60 * 1024 * 1024;
export const CSP =
  "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
  "connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const JSON_TYPE = "application/json; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const REASONS: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 413: "Content Too Large" };

export type Handler = (request: Request) => Response | Promise<Response>;

/** An aiohttp `web.HTTPException`: answered as it is, with the `_secure` headers. */
export class HttpError extends Error {
  constructor(readonly response: Response) {
    super(`HTTP ${response.status}`);
  }
}

/** `web.json_response(value, status=status)` */
export function json(value: unknown, status = 200) {
  return new Response(pyJson(value), { status, headers: { "Content-Type": JSON_TYPE } });
}

/** `web.HTTPxxx()`, or `web.HTTPxxx(text=json.dumps({"error": message}), content_type="application/json")`. */
export function httpError(status: number, message?: string, headers: Record<string, string> = {}) {
  const body = message === undefined ? `${status}: ${REASONS[status]}` : pyJson({ error: message });
  return new HttpError(new Response(body, { status, headers: { "Content-Type": message === undefined ? TEXT_TYPE : JSON_TYPE, ...headers } }));
}

/** `response.set_cookie(...)`: SimpleCookie writes the attributes sorted by name. */
export function setCookie(response: Response, name: string, value: string, options: { maxAge: number; secure: boolean }) {
  const attributes: [string, string | true][] = [["HttpOnly", true], ["Max-Age", String(options.maxAge)], ["Path", "/"], ["SameSite", "Strict"]];
  if (options.secure) attributes.push(["Secure", true]);
  response.headers.append("Set-Cookie", [`${name}=${value}`, ...attributes.map(([key, v]) => (v === true ? key : `${key}=${v}`))].join("; "));
}

/** `Portal._secure`: headers every answer carries unless the handler set them. */
function secure(path: string, response: Response) {
  const defaults: [string, string][] = [["Content-Security-Policy", CSP], ["Referrer-Policy", "no-referrer"], ["X-Content-Type-Options", "nosniff"], ["X-Robots-Tag", "noindex, nofollow, noarchive"]];
  if (path.startsWith("/api/")) defaults.push(["Cache-Control", "no-store"]);
  for (const [name, value] of defaults) if (!response.headers.has(name)) response.headers.set(name, value);
  return response;
}

/** aiohttp's answer to an unhandled exception: no portal headers, and the connection closes. */
function serverError(request: Request) {
  const title = "500 Internal Server Error";
  const html = request.headers.get("Accept")?.includes("text/html");
  const body = html
    ? `<html><head><title>${title}</title></head><body>\n<h1>${title}</h1>\nServer got itself in trouble\n</body></html>\n`
    : `${title}\n\nServer got itself in trouble`;
  return new Response(body, { status: 500, headers: { "Content-Type": html ? "text/html; charset=utf-8" : TEXT_TYPE, Connection: "close" } });
}

type Split = { scheme: string; netloc: string; path: string; query: string; fragment: string };

/** `urllib.parse.urlsplit`. Its ValueErrors are plain errors: in the guard they're a 500, as in Python. */
function urlsplit(raw: string): Split {
  let url = raw.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "", netloc = "", query = "", fragment = "";
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z][A-Za-z0-9+\-.]*$/.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith("//")) {
    const ends = [..."/?#"].map((c) => url.indexOf(c, 2)).filter((i) => i >= 0);
    const end = Math.min(url.length, ...ends);
    netloc = url.slice(2, end);
    url = url.slice(end);
    if (netloc.includes("[") !== netloc.includes("]")) throw new Error("Invalid IPv6 URL");
    if (netloc.includes("[")) checkBracketed(netloc);
  }
  const hash = url.indexOf("#");
  if (hash >= 0) [url, fragment] = [url.slice(0, hash), url.slice(hash + 1)];
  const question = url.indexOf("?");
  if (question >= 0) [url, query] = [url.slice(0, question), url.slice(question + 1)];
  return { scheme, netloc, path: url, query, fragment };
}

const after = (text: string, mark: string) => (text.includes(mark) ? text.slice(text.lastIndexOf(mark) + 1) : text);
const partition = (text: string, mark: string): [string, string] => {
  const i = text.indexOf(mark);
  return i < 0 ? [text, ""] : [text.slice(0, i), text.slice(i + 1)];
};

function checkBracketed(netloc: string) {
  const hostPort = after(netloc, "@");
  const open = hostPort.indexOf("[");
  let host: string;
  if (open >= 0) {
    if (open > 0) throw new Error("Invalid IPv6 URL");
    const [inside, rest] = partition(hostPort.slice(open + 1), "]");
    if (rest && !rest.startsWith(":")) throw new Error("Invalid IPv6 URL");
    host = inside;
  } else host = partition(hostPort, ":")[0];
  if (/^[vV]/.test(host)) {
    if (!/^[vV][a-fA-F0-9]+\..+$/s.test(host)) throw new Error("IPvFuture address is invalid");
  } else if (isIPv4(host)) throw new Error("An IPv4 address cannot be in brackets");
  else if (!isIPv6(host)) throw new Error(`'${host}' does not appear to be an IPv4 or IPv6 address`);
}

/** A parsed result's `.hostname` and `.port`; reading a bad port throws, as Python's property does. */
function hostinfo(netloc: string) {
  const hostPort = after(netloc, "@");
  let host: string, port: string;
  if (hostPort.includes("[")) {
    const [inside, rest] = partition(partition(hostPort, "[")[1], "]");
    [host, port] = [inside, partition(rest, ":")[1]];
  } else [host, port] = partition(hostPort, ":");
  const [name, zone] = partition(host, "%");
  return {
    hostname: host ? name.toLowerCase() + (host.includes("%") ? `%${zone}` : "") : null,
    port() {
      if (!port) return null;
      if (!/^[0-9]+$/.test(port)) throw new Error(`Port could not be cast to integer value as '${port}'`);
      const value = Number(port);
      if (value > 65535) throw new Error("Port out of range 0-65535");
      return value;
    },
  };
}

/** The configured origin as `Portal.__init__` reads it. */
export function portalOrigin(configured: string) {
  const parsed = urlsplit(configured);
  const { hostname } = hostinfo(parsed.netloc);
  if ((parsed.scheme !== "https" && parsed.scheme !== "http") || !hostname) throw new Error("origin must be an http(s) URL");
  return { origin: `${parsed.scheme}://${parsed.netloc}`, scheme: parsed.scheme, hostname };
}
export type Origin = ReturnType<typeof portalOrigin>;

/** `Portal._same_host_origin`: Origin names the host this request came in on. */
function sameHost(request: Request, portal: Origin) {
  const origin = request.headers.get("Origin");
  const host = request.headers.get("Host") ?? new URL(request.url).host;
  if (!origin || !host) return false;
  const parsed = urlsplit(origin);
  if (parsed.scheme !== portal.scheme || !parsed.netloc || parsed.path || parsed.query || parsed.fragment) return false;
  const fallback = portal.scheme === "https" ? 443 : 80;
  const theirs = hostinfo(parsed.netloc), ours = hostinfo(urlsplit(`${portal.scheme}://${host}`).netloc);
  return theirs.hostname !== null && ours.hostname !== null && theirs.hostname === ours.hostname.toLowerCase()
    && (theirs.port() || fallback) === (ours.port() || fallback);
}

/** `Portal._guard`, or null to go on to the handler. */
function guard(request: Request, path: string, portal: Origin) {
  const unsafe = !["GET", "HEAD"].includes(request.method) || path === "/ws";
  if (!unsafe || request.headers.get("Origin") === portal.origin) return null;
  const same = sameHost(request, portal);
  if (request.method === "POST" && path === "/api/logout" && same) return null;
  return same ? json({ error: `This portal moved to ${portal.origin}`, origin: portal.origin }, 403) : json({ error: "bad origin" }, 403);
}

/** The request's Content-Encoding as aiohttp's parser keeps it. */
function encoding(request: Request) {
  const raw = request.headers.get("Content-Encoding") ?? "";
  // oxlint-disable-next-line no-control-regex
  const lower = /^[\x00-\x7f]*$/.test(raw) ? raw.toLowerCase() : "";
  return ["gzip", "deflate", "br", "zstd"].includes(lower) ? lower : null;
}

function inflate(raw: Uint8Array, kind: string) {
  const limit = { maxOutputLength: MAX_BODY + 1 };
  try {
    if (kind === "gzip") return gunzipSync(raw, { ...limit, finishFlush: constants.Z_SYNC_FLUSH });
    if (kind === "zstd") return zstdDecompressSync(raw, limit);
    return (raw[0]! & 0xf) === 8 ? inflateSync(raw, limit) : inflateRawSync(raw, limit);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return new Uint8Array(MAX_BODY + 1);
    throw new Error("Can not decode content-encoding", { cause: error });
  }
}

/** `await request.json()`: the body decompressed, held to client_max_size, decoded by charset, then `json.loads`. */
export async function readJson(request: Request): Promise<PyValue> {
  let body = new Uint8Array(await request.arrayBuffer());
  const kind = encoding(request);
  if (kind && body.length) body = inflate(body, kind);
  if (body.length > MAX_BODY) throw new HttpError(new Response(`Maximum request body size ${MAX_BODY} exceeded.`, { status: 413, headers: { "Content-Type": TEXT_TYPE } }));
  return loadsBody(body, request.headers.get("Content-Type"));
}

/** The portal's public app for the given routes ("METHOD /path"), answering as Python's would. */
export function portal(origin: Origin, routes: Record<string, Handler>) {
  return async (request: Request) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    // aiohttp's parser refuses brotli before any route runs: it has no decoder installed.
    if (encoding(request) === "br") {
      return new Response("Can not decode content-encoding: brotli (br). Please install `Brotli`", { status: 400, headers: { "Content-Type": TEXT_TYPE } });
    }
    const handler = routes[`${request.method} ${path}`];
    let response: Response;
    try {
      const refused = guard(request, path, origin);
      if (refused) return refused;
      if (!handler) throw httpError(404);
      response = await handler(request);
    } catch (error) {
      if (error instanceof HttpError) response = error.response;
      else if (error instanceof PyValueError) response = json({ error: error.message }, 400);
      else if (error instanceof LinkConnectionError) response = json({ error: "Nako is offline right now" }, 503);
      else return serverError(request);
    }
    return secure(path, response);
  };
}
