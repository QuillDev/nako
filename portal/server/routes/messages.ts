/**
 * Sending a message, as server.py answers it: a new chat (POST /api/sessions) or one more message
 * in a chat (POST /api/sessions/{session}/messages), each a form with the text, an optional client
 * id and model, and files up to 25 MiB each. The form is read as aiohttp's `request.post()` reads it.
 */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import type { Hub, Upload } from "../hub/api.ts";
import { decodeCharset, loads, PyValueError } from "../pyjson.ts";
import { HttpError, MAX_BODY, json, requireLogin, type Handler, type Origin } from "../reply.ts";
import { isDict } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { pyStrip } from "../transcript/py.ts";
import { SESSION_ID } from "../transcript/transcript.ts";
import { guessType } from "./static.ts";

/** One file's limit (server.py MAX_FILE). */
export const MAX_FILE = 25 * 1024 * 1024;
/** aiohttp's client_max_fields. */
const MAX_FIELDS = 1000;
const TEXT_TYPE = "text/plain; charset=utf-8";
// RFC 9110 token characters, as aiohttp's multipart module checks them.
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** A part of the form: text as aiohttp decodes it, raw bytes for a non-text part, or a file. */
type FieldValue = string | { bytes: Uint8Array } | { file: Upload & { filename: string } };
type Form = [string, FieldValue][];

const tooLarge = (text: string) => new HttpError(new Response(text, { status: 413, headers: { "Content-Type": TEXT_TYPE } }));

/** `parse_mimetype`: the lowercased type and its parameters (first one of a name wins on `.get`). */
function mimetype(raw: string) {
  const [type = "", ...rest] = raw.split(";");
  const params = new Map<string, string>();
  for (const item of rest) {
    if (!item.trim()) continue;
    const at = item.indexOf("=");
    const key = (at < 0 ? item : item.slice(0, at)).toLowerCase().trim();
    if (!params.has(key)) params.set(key, (at < 0 ? "" : item.slice(at + 1)).replace(/^[ "]+|[ "]+$/g, ""));
  }
  return { type: type.trim().toLowerCase(), params };
}

/** `parse_content_disposition` + `content_disposition_filename` for the two names the portal reads. */
function disposition(header: string | undefined): { name: string | null; filename: string | null } {
  const none = { name: null, filename: null };
  if (!header) return none;
  const [kind = "", ...parts] = header.split(";");
  if (!TOKEN.test(kind.trim())) return none;
  const params = new Map<string, string>();
  while (parts.length) {
    const item = parts.shift()!;
    if (!item) continue;
    const at = item.indexOf("=");
    if (at < 0) return none;
    const key = item.slice(0, at).toLowerCase().trim();
    let value = item.slice(at + 1).replace(/^\s+/, "");
    if (params.has(key)) return none;
    if (!TOKEN.test(key)) continue;
    if (key.endsWith("*")) {
      // RFC 5987: charset'lang'pct-encoded; only UTF-8 (the default) is read here.
      const pieces = value.split("'");
      if (!TOKEN.test(value) || pieces.length !== 3) continue;
      const charset = (pieces[0] || "utf-8").toLowerCase().replace(/_/g, "-");
      if (charset !== "utf-8" && charset !== "utf8") continue;
      try {
        value = decodeURIComponent(pieces[2]!);
      } catch {
        continue;
      }
    } else {
      const trimmed = value.replace(/\s+$/, "");
      if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) value = trimmed.slice(1, -1).replace(/^[\\/]+/, "").replace(/\\(.)/g, "$1");
      else if (!TOKEN.test(value)) {
        const joined = parts.length ? `${value};${parts[0]}` : "";
        if (joined.length >= 2 && joined.startsWith('"') && joined.endsWith('"')) {
          parts.shift();
          value = joined.slice(1, -1).replace(/^[\\/]+/, "").replace(/\\(.)/g, "$1");
        } else return none;
      }
    }
    params.set(key, value);
  }
  const pick = (name: string) => params.get(`${name}*`) ?? params.get(name) ?? null;
  return { name: pick("name"), filename: pick("filename") };
}

const indexOf = (hay: Uint8Array, needle: Uint8Array, from: number) => Buffer.from(hay.buffer, hay.byteOffset, hay.byteLength).indexOf(needle, from);
const ascii = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

/** `repr(bytes)`, for messages that name a boundary. */
function bytesRepr(bytes: Uint8Array) {
  const text = ascii(bytes);
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (byte < 0x20 || byte >= 0x7f) out += `\\x${byte.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return `b${quote}${out}${quote}`;
}

/** `str(bytearray(...))`: what `str(form.get("text"))` gives for a part that isn't text. */
const bytearrayStr = (bytes: Uint8Array) => `bytearray(${bytesRepr(bytes)})`;

/** A multipart/form-data body, read part by part as aiohttp's MultipartReader does. */
function multipart(body: Uint8Array, contentType: string): Form {
  const boundaryParam = mimetype(contentType).params.get("boundary");
  if (boundaryParam === undefined) throw new PyValueError(`boundary missed for Content-Type: ${contentType}`);
  if (boundaryParam.length > 70) throw new PyValueError(`boundary '${boundaryParam}' is too long (70 chars max)`);
  const boundary = Buffer.from(`--${boundaryParam}`, "latin1");
  const delimiter = Buffer.concat([Buffer.from("\r\n"), boundary]);
  const lines = (from: number) => {
    const end = indexOf(body, Buffer.from("\n"), from);
    return end < 0 ? [body.subarray(from), body.length] as const : [body.subarray(from, end + 1), end + 1] as const;
  };
  // Skip to the first boundary line.
  let at = 0;
  for (;;) {
    if (at >= body.length) throw new PyValueError(`Could not find starting boundary ${bytesRepr(boundary)}`);
    const [line, next] = lines(at);
    at = next;
    const bare = ascii(line).replace(/\s+$/, "");
    if (bare === ascii(boundary)) break;
    if (bare === `${ascii(boundary)}--`) return [];
  }
  const form: Form = [];
  for (;;) {
    const headers = new Map<string, string>();
    for (;;) {
      const [line, next] = lines(at);
      at = next;
      const text = Buffer.from(line).toString("utf8").replace(/\r?\n$/, "");
      if (!text) break;
      const colon = text.indexOf(":");
      if (colon > 0) {
        const name = text.slice(0, colon).trim().toLowerCase();
        if (!headers.has(name)) headers.set(name, text.slice(colon + 1).trim());
      }
    }
    const end = indexOf(body, delimiter, at);
    if (end < 0) throw new PyValueError("Reading after EOF");
    const data = body.subarray(at, end);
    at = end + 2;
    if (form.length >= MAX_FIELDS) throw tooLarge(`Maximum number of form fields ${MAX_FIELDS} exceeded.`);
    const type = headers.get("content-type");
    const { name, filename } = disposition(headers.get("content-disposition"));
    if (name === null) throw new PyValueError("Multipart field missing name.");
    if (type !== undefined && mimetype(type).type.startsWith("multipart/")) throw new PyValueError("To decode nested multipart you need to use custom reader");
    if (filename) form.push([name, { file: { filename, content_type: type ?? "application/octet-stream", data } }]);
    else if (type === undefined || type.startsWith("text/")) form.push([name, decodeCharset(data, (type && mimetype(type).params.get("charset")) || "utf-8")]);
    else form.push([name, { bytes: data }]);
    const [line, next] = lines(at);
    const bare = ascii(line).replace(/\s+$/, "");
    if (bare === `${ascii(boundary)}--`) return form;
    if (bare !== ascii(boundary)) throw new PyValueError(`Invalid boundary ${bytesRepr(Buffer.from(bare, "latin1"))}, expected ${bytesRepr(boundary)}`);
    at = next;
  }
}

/** An urlencoded body: `parse_qsl(..., keep_blank_values=True)`. */
function urlencoded(body: Uint8Array, charset: string | undefined): Form {
  // bytes.rstrip() then decode: only ASCII whitespace comes off.
  let end = body.length;
  while (end > 0 && [0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d].includes(body[end - 1]!)) end--;
  const text = decodeCharset(body.subarray(0, end), charset);
  if (!text) return [];
  // yarl's query_to_pairs: more than client_max_fields pieces is refused before any is read.
  if ((text.match(/&/g)?.length ?? 0) >= MAX_FIELDS) throw tooLarge(`Maximum number of form fields ${MAX_FIELDS} exceeded.`);
  const plain = !text.includes("%");
  const decode = (raw: string) => (plain ? raw : new URLSearchParams(`x=${raw.replaceAll("&", "%26")}`).get("x")!);
  const pairs: Form = [];
  for (const piece of (plain ? text.replaceAll("+", " ") : text).split("&")) {
    if (!piece) continue;
    const at = piece.indexOf("=");
    pairs.push([decode(at < 0 ? piece : piece.slice(0, at)), at < 0 ? "" : decode(piece.slice(at + 1))]);
  }
  return pairs;
}

/** `await request.post()` */
async function readForm(request: Request): Promise<Form> {
  const raw = request.headers.get("Content-Type");
  const type = raw === null ? "application/octet-stream" : mimetype(raw).type;
  if (type !== "" && type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") return [];
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_BODY) throw tooLarge(`Maximum request body size ${MAX_BODY} exceeded.`);
  if (type === "multipart/form-data") return multipart(body, raw!);
  return body.length ? urlencoded(body, (raw && mimetype(raw).params.get("charset")) || undefined) : [];
}

const first = (form: Form, name: string) => form.find(([key]) => key === name)?.[1];
const truthy = (value: FieldValue | undefined) => value !== undefined && (typeof value === "string" ? value !== "" : "bytes" in value ? value.bytes.length > 0 : true);

/** `str(value or "")` for a text or raw part. */
function asText(value: FieldValue | undefined) {
  if (!truthy(value)) return "";
  if (typeof value === "string") return value;
  if ("bytes" in value!) return bytearrayStr(value.bytes);
  // str(FileField) names the part's temporary file object: never the same twice.
  throw new Error("a file where text was expected");
}

/** `posixpath.basename` as `Path(name).name` reads it: trailing slashes dropped first. */
function baseName(name: string) {
  const trimmed = name.replace(/\/+$/, "");
  const last = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  return last === "." ? "" : last;
}

/** `_message`: the text as typed, the files (each under 25 MiB) and the client's message id. */
function message(form: Form) {
  const text = asText(first(form, "text")).replaceAll("\r\n", "\n");
  const clientId = pyStrip(asText(first(form, "id"))) || null;
  const files: Upload[] = [];
  for (const [key, value] of form) {
    if (key !== "file" || typeof value === "string" || !("file" in value) || !value.file.filename) continue;
    const { filename, content_type, data } = value.file;
    if (data.length > MAX_FILE) throw new PyValueError("Files must be under 25 MiB");
    files.push({ filename: baseName(filename), content_type: (content_type || guessType(filename)) ?? (null as unknown as string), data });
  }
  return { text, files, clientId };
}

/** The hub as these routes use it (hub/api.ts names). */
export type MessagesHub = Pick<Hub, "connected"> & {
  create(text: unknown, files?: Upload[], title?: unknown, cwd?: unknown, yolo?: unknown, archived?: unknown, sender?: unknown, model?: unknown): Promise<unknown>;
  send(session: string, text: unknown, files?: Upload[], sender?: unknown, clientId?: unknown): Promise<unknown>;
};

export function messageRoutes(store: Store, origin: Origin, hub: MessagesHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const online = () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
  };

  return {
    "POST /api/sessions": async (request) => {
      signedIn(request);
      online();
      const form = await readForm(request);
      const { text, files } = message(form);
      if (!pyStrip(text) && !files.length) throw new PyValueError("Write something first");
      const raw = first(form, "model");
      // json.loads(str(form["model"])): an empty part is "" (a 400), a non-text part its bytearray repr.
      const model = raw === undefined ? null : loads(typeof raw === "string" ? raw : asText(raw), true);
      if (model !== null && !isDict(model)) throw new PyValueError("Pick model settings");
      return json(await hub.create(text, files, null, null, false, false, null, model));
    },
    "POST /api/sessions/{session}/messages": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
      online();
      const { text, files, clientId } = message(await readForm(request));
      if (clientId) return json(await hub.send(session, text, files, null, clientId));
      return json(await hub.send(session, text, files));
    },
  };
}
