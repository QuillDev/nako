/**
 * How the Python portal answers, for routes served natively here: aiohttp's `json_response`,
 * the `_guard` middleware (origin check, error mapping) and `_secure` headers, aiohttp's own
 * error pages, request bodies as `request.json()` reads them, and cookies as `set_cookie` writes them.
 */
import { isIPv4, isIPv6 } from "node:net";
import { constants, gunzipSync, inflateRawSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { LinkConnectionError } from "../../agent/src/transports/portal-peer.ts";
import { loadsBody, PyValueError, type PyValue } from "./pyjson.ts";
import { isDict, pyJson, StoreError, type Dict } from "./store/python.ts";

/** aiohttp's client_max_size for the public app. */
export const MAX_BODY = 60 * 1024 * 1024;
export const CSP =
  "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
  "connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const JSON_TYPE = "application/json; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const REASONS: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 413: "Content Too Large" };

/** A route's handler; `params` holds the route's `{name}` parts, unquoted as aiohttp's match_info. */
export type Handler = (request: Request, params: Record<string, string>) => Response | Promise<Response>;

/** An aiohttp `web.HTTPException`: answered as it is, with the `_secure` headers. */
export class HttpError extends Error {
  constructor(readonly response: Response) {
    super(`HTTP ${response.status}`);
  }
}

/**
 * Raised where aiohttp fails after the handler returned (inside a FileResponse's prepare): it closes
 * the connection with no answer, and so does the front.
 */
export class DropConnection extends Error {}

/** An empty answer as aiohttp's `StreamResponse.prepare` sends one with no length set: chunked, with aiohttp's default type. */
export function bareResponse(request: Request, status: number, headers: Record<string, string>) {
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const body = new ReadableStream({ type: "direct", async pull(controller: { flush(): Promise<void>; close(): void }) {
    await controller.flush();
    controller.close();
  } } as unknown as UnderlyingDefaultSource);
  // aiohttp's default type only where the handler set none.
  const typed = Object.keys(headers).some((name) => name.toLowerCase() === "content-type");
  return new Response(body, { status, headers: typed ? headers : { ...headers, "Content-Type": "application/octet-stream" } });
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

/** A TimeoutError nothing caught (an agent call past its timeout): aiohttp answers it 504 itself. */
export class PyTimeoutError extends Error {}

/** aiohttp's answer to an unhandled TimeoutError: an empty 504 without the portal headers, and the connection closes. */
const gatewayTimeout = () => new Response("", { status: 504, headers: { "Content-Type": "text/plain", Connection: "close" } });

/** aiohttp's answer to an unhandled exception: no portal headers, and the connection closes. */
export function serverError(request: Request) {
  const title = "500 Internal Server Error";
  const html = request.headers.get("Accept")?.includes("text/html");
  const body = html
    ? `<html><head><title>${title}</title></head><body>\n<h1>${title}</h1>\nServer got itself in trouble\n</body></html>\n`
    : `${title}\n\nServer got itself in trouble`;
  return new Response(body, { status: 500, headers: { "Content-Type": html ? "text/html; charset=utf-8" : TEXT_TYPE, Connection: "close" } });
}

type Split = { scheme: string; netloc: string; path: string; query: string; fragment: string };

/** `urllib.parse.urlsplit`. Its ValueErrors are plain errors: in the guard they're a 500, as in Python. */
export function urlsplit(raw: string): Split {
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
  checkNfkc(netloc);
  return { scheme, netloc, path: url, query, fragment };
}

/** urlsplit's `_checknetloc`: a host whose NFKC form grows a URL delimiter is refused. */
function checkNfkc(netloc: string) {
  // oxlint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(netloc)) return;
  const n = netloc.replace(/[@:#?]/g, "");
  const normal = n.normalize("NFKC");
  if (n !== normal && /[/?#@:]/.test(normal)) throw new Error(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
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

/**
 * `await request.json()`: the body decompressed, held to client_max_size, decoded by charset, then `json.loads`.
 * `store` parses into the values store/store.ts takes (see `loads`).
 */
export async function readJson(request: Request, store = false): Promise<PyValue> {
  let body = new Uint8Array(await request.arrayBuffer());
  const kind = encoding(request);
  if (kind && body.length) body = inflate(body, kind);
  if (body.length > MAX_BODY) throw new HttpError(new Response(`Maximum request body size ${MAX_BODY} exceeded.`, { status: 413, headers: { "Content-Type": TEXT_TYPE } }));
  return loadsBody(body, request.headers.get("Content-Type"), store);
}

/** `body.get(...)` on JSON that isn't an object is an AttributeError in Python: a 500. */
export function jsonObject(body: unknown): Dict {
  if (!isDict(body)) throw new TypeError("body is not an object");
  return body;
}

// aiohttp's Cookie header parser (_cookie_helpers.parse_cookie_header), under re.ASCII.
const COOKIE_KEY = String.raw`[\w!#%&'~\`><@,:/$*+\-.^|)(?}{[\]]+`;
const COOKIE_VALUE = [
  String.raw`"(?:[^\\"]|\\.)*"`,
  String.raw`"[^";]*`,
  String.raw`(?:\w{3,6}day|\w{3}),[ \t\n\r\f\v][\w \t\n\r\f\v-]{9,11}[ \t\n\r\f\v][\d:]{8}[ \t\n\r\f\v](?:GMT|[+-]\d{4})`,
  String.raw`\w{3}[ \t\n\r\f\v]+\w{3}[ \t\n\r\f\v]+[ \t\n\r\f\v\d]\d[ \t\n\r\f\v]+\d{2}:\d{2}:\d{2}[ \t\n\r\f\v]+\d{4}`,
  String.raw`[\w!#%&'~\`><@,:/$*+\-.^|)(?}{=[\]]*`,
].join("|");
const SP = "[ \\t\\n\\r\\f\\v]";
const COOKIE_PAIR = new RegExp(`${SP}*(${COOKIE_KEY})(?:${SP}*=${SP}*(${COOKIE_VALUE}))?${SP}*(?:${SP}+|;|$)`, "y");
const COOKIE_NAME = /^[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]+$/;

/** http.cookies._unquote */
function unquoteCookie(value: string) {
  if (value.length < 2 || value[0] !== '"' || value.at(-1) !== '"') return value;
  return value.slice(1, -1).replace(/\\(?:([0-3][0-7][0-7])|(.))/gs, (_, octal: string | undefined, char: string) => (octal ? String.fromCharCode(parseInt(octal, 8)) : char));
}

/** `request.cookies`: every cookie in the Cookie header, a later one winning. */
export function cookies(request: Request) {
  const header = request.headers.get("Cookie") ?? "";
  const out = new Map<string, string>();
  for (let i = 0; i < header.length;) {
    COOKIE_PAIR.lastIndex = i;
    const match = COOKIE_PAIR.exec(header);
    if (!match) {
      const semi = header.indexOf(";", i), eq = header.indexOf("=", i);
      if (eq >= 0 && (semi < 0 || eq < semi)) {
        const key = header.slice(i, eq).trim();
        if (COOKIE_NAME.test(key)) out.set(key, unquoteCookie(header.slice(eq + 1, semi < 0 ? header.length : semi).trim()));
      }
      i = semi < 0 ? header.length : semi + 1;
      continue;
    }
    i = COOKIE_PAIR.lastIndex;
    if (COOKIE_NAME.test(match[1]!)) out.set(match[1]!, unquoteCookie(match[2] ?? ""));
  }
  return out;
}

/** `_require`: the signed-in passkey's id, or a 401 `{"error": "sign in"}`. */
export function requireLogin(store: { login(token: string | undefined): Uint8Array | null }, request: Request, cookie: string) {
  const credential = store.login(cookies(request).get(cookie));
  if (credential === null) throw httpError(401, "sign in");
  return credential;
}

const hexByte = (byte: number) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;

/**
 * yarl's path unquoting: %XX runs decoded as UTF-8, a byte that isn't valid UTF-8 kept as %XX.
 * `safe` keeps %2F and %25 escaped (URL.path_safe, what aiohttp matches routes on).
 */
export function unquotePath(raw: string, safe: boolean) {
  let out = "";
  for (let i = 0; i < raw.length;) {
    const bytes: number[] = [];
    while (raw[i] === "%" && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 3;
    }
    if (!bytes.length) {
      out += raw[i++];
      continue;
    }
    for (let k = 0; k < bytes.length;) {
      const lead = bytes[k]!;
      const need = lead < 0x80 ? 0 : lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1;
      const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
      const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
      const valid = need >= 0 && k + need < bytes.length
        && bytes.slice(k + 1, k + 1 + need).every((byte, j) => (j === 0 ? byte >= low && byte <= high : byte >= 0x80 && byte <= 0xbf));
      if (!valid) {
        out += hexByte(lead);
        k++;
      } else if (safe && (lead === 0x2f || lead === 0x25)) {
        out += hexByte(lead);
        k++;
      } else {
        out += Buffer.from(bytes.slice(k, k + need + 1)).toString("utf8");
        k += need + 1;
      }
    }
  }
  return out;
}

/** The path aiohttp matches routes on (`URL.path_safe`). */
export const routePath = (request: Request) => unquotePath(new URL(request.url).pathname, true);

export type Compiled = { method: string; pattern: RegExp; names: string[]; handler: Handler };

/** Route keys \`METHOD /path/{name}\` as aiohttp matches them: each {name} one segment without braces, {name:regex} the regex. */
export function compile(routes: Record<string, Handler>): Compiled[] {
  return Object.entries(routes).map(([key, handler]) => {
    const [method, template] = key.split(" ", 2) as [string, string];
    const names: string[] = [];
    const source = template.split(/(\{\w+(?::[^{}]+)?\})/).map((part) => {
      const [, name, regex] = /^\{(\w+)(?::([^{}]+))?\}$/.exec(part) ?? [];
      if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(name);
      return `(${regex ?? "[^{}/]+"})`;
    }).join("");
    return { method, pattern: new RegExp(`^${source}$`), names, handler };
  });
}

/** aiohttp answers a request that asked to close with `Connection: close`; Bun closes the connection but doesn't say so. */
export function keepClose(request: Request, response: Response | undefined) {
  if (response && /(^|,)\s*close\s*(,|$)/i.test(request.headers.get("Connection") ?? "") && !response.headers.has("Connection")) response.headers.set("Connection", "close");
  return response;
}

/** aiohttp's Server header, from the Python the portal runs (3.14) and its aiohttp (3.14.5). */
const AIOHTTP_SERVER = "Python/3.14 aiohttp/3.14.5";

/** aiohttp's own 404, or its 405 with the path's methods in Allow. */
export function unrouted(table: Compiled[], safePath: string) {
  const allowed = new Set<string>();
  for (const route of table) {
    if (!route.pattern.test(safePath)) continue;
    allowed.add(route.method);
    if (route.method === "GET") allowed.add("HEAD");
  }
  // aiohttp names itself on the answers it writes on its own; the handlers' answers it leaves alone.
  const headers = { "Content-Type": TEXT_TYPE, Server: AIOHTTP_SERVER };
  if (!allowed.size) return new Response("404: Not Found", { status: 404, headers });
  return new Response("405: Method Not Allowed", { status: 405, headers: { ...headers, Allow: [...allowed].sort().join(",") } });
}

const catchAll = (route: Compiled) => route.pattern.source.endsWith("(.*)$");

export function find(table: Compiled[], method: string, safePath: string) {
  for (const want of method === "HEAD" ? ["HEAD", "GET"] : [method]) {
    for (const route of table) {
      const match = route.method === want ? route.pattern.exec(safePath) : null;
      if (match) return { handler: route.handler, params: Object.fromEntries(route.names.map((name, i) => [name, match[i + 1]!.replaceAll("%2F", "/").replaceAll("%25", "%")])) };
    }
  }
  return null;
}

/** The portal's public app for the given routes ("METHOD /path"), answering as Python's would. */
export function portal(origin: Origin, routes: Record<string, Handler>) {
  // Python registers its catch-all (`/{path:.*}`) last, so every named route wins over it. Keep that
  // whatever order the route maps were merged in.
  const table = compile(routes).sort((a, b) => Number(catchAll(a)) - Number(catchAll(b)));
  return async (request: Request) => {
    const raw = new URL(request.url).pathname;
    const path = unquotePath(raw, false);
    // aiohttp's parser refuses brotli before any route runs: it has no decoder installed.
    if (encoding(request) === "br") {
      return new Response("Can not decode content-encoding: brotli (br). Please install `Brotli`", { status: 400, headers: { "Content-Type": TEXT_TYPE } });
    }
    const safePath = unquotePath(raw, true);
    const route = find(table, request.method, safePath);
    let response: Response;
    try {
      const refused = guard(request, path, origin);
      if (refused) return refused;
      response = route ? await route.handler(request, route.params) : unrouted(table, safePath);
    } catch (error) {
      if (error instanceof HttpError) response = error.response;
      else if (error instanceof PyValueError || (error instanceof StoreError && error.badRequest)) response = json({ error: error.message }, 400);
      else if (error instanceof LinkConnectionError) response = json({ error: "Nako is offline right now" }, 503);
      else if (error instanceof PyTimeoutError) return gatewayTimeout();
      else if (error instanceof DropConnection) throw error;
      else return serverError(request);
    }
    // Bun writes no Date on a HEAD answer; aiohttp writes one on every answer.
    if (request.method === "HEAD" && !response.headers.has("Date")) response.headers.set("Date", new Date().toUTCString());
    return secure(path, response);
  };
}

/** A native socket's side of the connection, as Bun's ServerWebSocket gives it. */
export type SocketPeer = { send(text: string): number; close(code?: number, reason?: string): void; terminate(): void; readonly readyState: number };
/** What a native WebSocket route runs once the front upgrades the request. */
export interface NativeSocket {
  open(peer: SocketPeer): void | Promise<void>;
  message(data: string | Buffer): void | Promise<void>;
  closed(): void;
}
/** A route's answer that asks the front to upgrade the request into `socket` (Bun upgrades from the server only). */
export class SocketUpgrade extends Response {
  constructor(readonly socket: NativeSocket) {
    super(null, { status: 200 });
  }
}
