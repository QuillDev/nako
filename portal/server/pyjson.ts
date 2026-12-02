/** `json.loads` and aiohttp's `request.json()` as the Python portal runs them, error messages included. */
import { PyFloat } from "./store/python.ts";

/** Raised where Python raises a ValueError: the portal answers 400 with its message. */
export class PyValueError extends Error {}

/** A parsed JSON object, keys in document order (a later duplicate wins, as in a Python dict). */
export type PyDict = { [key: string]: PyValue };
export type PyValue = null | boolean | number | bigint | string | PyFloat | PyValue[] | PyDict;

export const isDict = (value: unknown): value is PyDict => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof PyFloat);

const UTF8_ALIASES = new Set(["utf_8", "utf8", "u8", "utf", "cp65001", "utf8_ucs2", "utf8_ucs4"]);
const LATIN1_ALIASES = new Set(["latin_1", "latin1", "iso8859_1", "iso_8859_1", "8859", "cp819", "l1", "latin", "iso_ir_100", "csisolatin1", "iso_8859_1_1987", "ibm819"]);
const ASCII_ALIASES = new Set(["ascii", "us_ascii", "646", "ansi_x3.4_1968", "ansi_x3_4_1968", "ansi_x3.4_1986", "cp367", "csascii", "ibm367", "iso646_us", "iso_646.irv_1991", "iso_ir_6", "us"]);

/** Python's strict UTF-8 decode, with its UnicodeDecodeError message. */
function utf8(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i]!;
    if (lead < 0x80) { i++; continue; }
    const need = lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1;
    const fail = (end: number, reason: string) => {
      throw new PyValueError(end - i === 1
        ? `'utf-8' codec can't decode byte 0x${lead.toString(16).padStart(2, "0")} in position ${i}: ${reason}`
        : `'utf-8' codec can't decode bytes in position ${i}-${end - 1}: ${reason}`);
    };
    if (need < 0) fail(i + 1, "invalid start byte");
    const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    for (let k = 1; k <= need; k++) {
      if (i + k >= bytes.length) fail(bytes.length, "unexpected end of data");
      const byte = bytes[i + k]!;
      if (k === 1 ? byte < low || byte > high : byte < 0x80 || byte > 0xbf) fail(i + k, "invalid continuation byte");
    }
    i += need + 1;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

export function decodeCharset(bytes: Uint8Array, charset: string | undefined) {
  const name = (charset ?? "utf-8").toLowerCase().replace(/[^a-z0-9.]+/g, "_").replace(/^_+|_+$/g, "");
  if (UTF8_ALIASES.has(name)) return utf8(bytes);
  if (LATIN1_ALIASES.has(name)) return String.fromCharCode(...bytes);
  if (ASCII_ALIASES.has(name)) {
    const bad = bytes.findIndex((byte) => byte > 0x7f);
    if (bad >= 0) throw new PyValueError(`'ascii' codec can't decode byte 0x${bytes[bad]!.toString(16)} in position ${bad}: ordinal not in range(128)`);
    return String.fromCharCode(...bytes);
  }
  // Python raises LookupError for a charset it doesn't know, which the portal answers with a 500.
  // A real codec beyond these three is not mirrored and lands there too.
  throw new Error(`unknown encoding: ${charset}`);
}

/** The charset parameter of a Content-Type header, as aiohttp reads it. */
export function charsetOf(contentType: string | null) {
  const match = contentType?.match(/;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]*))/i);
  return match ? (match[1] ?? match[2]) : undefined;
}

/** `bytes.decode(encoding, "surrogatepass")` for the UTFs `json.detect_encoding` picks. */
function decodeUtf(raw: Uint8Array, encoding: string) {
  const units: number[] = [];
  if (encoding.startsWith("utf-8")) {
    let i = encoding === "utf-8-sig" ? 3 : 0;
    while (i < raw.length) {
      const lead = raw[i]!;
      const need = lead < 0x80 ? 0 : lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1;
      if (need < 0) throw new PyValueError("invalid start byte");
      // surrogatepass lets ED A0..BF through as a lone surrogate.
      const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
      const high = lead === 0xf4 ? 0x8f : 0xbf;
      let code = need === 0 ? lead : lead & (0x3f >> need);
      for (let k = 1; k <= need; k++) {
        const byte = raw[i + k];
        if (byte === undefined || (k === 1 ? byte < low || byte > high : byte < 0x80 || byte > 0xbf)) throw new PyValueError("invalid continuation byte");
        code = (code << 6) | (byte & 0x3f);
      }
      i += need + 1;
      if (code > 0xffff) units.push(0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 0x3ff));
      else units.push(code);
    }
  } else {
    const size = encoding.startsWith("utf-16") ? 2 : 4;
    let little = encoding.endsWith("le");
    let i = 0;
    if (encoding === "utf-16" || encoding === "utf-32") {
      little = raw[0] === 0xff;
      i = size;
    }
    if ((raw.length - i) % size) throw new PyValueError("truncated data");
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (; i < raw.length; i += size) {
      const code = size === 2 ? view.getUint16(i, little) : view.getUint32(i, little);
      if (code > 0x10ffff) throw new PyValueError("code point not in range(0x110000)");
      if (code > 0xffff) units.push(0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 0x3ff));
      else units.push(code);
    }
  }
  let out = "";
  for (let i = 0; i < units.length; i += 8192) out += String.fromCharCode(...units.slice(i, i + 8192));
  return out;
}

/** `json.detect_encoding`: which UTF a JSON document in bytes is written in. */
function detectEncoding(b: Uint8Array) {
  const starts = (...bytes: number[]) => bytes.every((byte, i) => b[i] === byte);
  if (starts(0x00, 0x00, 0xfe, 0xff) || starts(0xff, 0xfe, 0x00, 0x00)) return "utf-32";
  if (starts(0xfe, 0xff) || starts(0xff, 0xfe)) return "utf-16";
  if (starts(0xef, 0xbb, 0xbf)) return "utf-8-sig";
  if (b.length >= 4) {
    if (!b[0]) return b[1] ? "utf-16-be" : "utf-32-be";
    if (!b[1]) return b[2] || b[3] ? "utf-16-le" : "utf-32-le";
  } else if (b.length === 2) {
    if (!b[0]) return "utf-16-be";
    if (!b[1]) return "utf-16-le";
  }
  return "utf-8";
}

/** `json.loads(raw_bytes)`: the UTF detected, decoded with surrogatepass. A decode error is a ValueError too. */
export function loadsBytes(raw: Uint8Array): PyValue {
  return loads(decodeUtf(raw, detectEncoding(raw)));
}

/** aiohttp's `request.text()` then `json.loads`, failing the way they fail. `store` as in `loads`. */
export function loadsBody(bytes: Uint8Array, contentType: string | null, store = false): PyValue {
  return loads(decodeCharset(bytes, charsetOf(contentType)), store);
}

const WS = " \t\n\r";
const MAX_INT_DIGITS = 4300;
// Python 3.14 runs out of C stack (a RecursionError, so a 500) past this many nested arrays or
// objects (measured near 65,185 levels; the exact point moves with how much C stack is in use).
const MAX_DEPTH = 65185;

class StopScan {
  constructor(readonly index: number) {}
}

class NeedsScan {}
const INDEX_KEY = /^(?:0|[1-9][0-9]*)$/;

/** `loads(text, true)` through the native parser: the same values, or NeedsScan for input only the
 * scanner reads right (bad JSON, an integer-like key a Map must keep in place, an oversized int). */
function nativeStore(text: string): PyValue {
  return JSON.parse(text, (_key, value, context?: { source?: string }) => {
    if (typeof value === "number") {
      const raw = context!.source!;
      if (/[.eE]/.test(raw)) return Number.isInteger(value) ? new PyFloat(value) : value;
      if (raw.replace("-", "").length > MAX_INT_DIGITS) throw new NeedsScan();
      const big = BigInt(raw);
      return big >= -(2n ** 53n) && big <= 2n ** 53n ? Number(big) : big;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Map || value instanceof PyFloat) return value;
    const keys = Object.keys(value);
    if (keys.some((key) => INDEX_KEY.test(key))) throw new NeedsScan();
    return new Map(keys.map((key) => [key, value[key]]));
  }) as PyValue;
}

/**
 * `json.loads(text)` from CPython's C scanner. Positions count code points, as Python's do.
 * With `store`, values come back as store/python.ts holds them: objects as Maps (a JS object puts
 * integer-like keys first) and whole-number floats (1.0, 1e20) as PyFloat, so str() and
 * isinstance(x, int) see what Python sees.
 */
export function loads(text: string, store = false): PyValue {
  if (store) {
    try {
      return nativeStore(text);
    } catch {
      // The scanner below reads it, or fails with Python's message.
    }
  }
  const s = Array.from(text);
  const fail = (message: string, pos: number): never => {
    let line = 1, last = -1;
    for (let i = 0; i < pos; i++) if (s[i] === "\n") { line++; last = i; }
    throw new PyValueError(`${message}: line ${line} column ${pos - last} (char ${pos})`);
  };
  if (s[0] === "\ufeff") fail("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0);
  const end = s.length - 1;
  const skip = (i: number) => { while (i <= end && WS.includes(s[i]!)) i++; return i; };
  const hex = (from: number) => {
    let value = 0;
    for (let i = from; i < from + 4; i++) {
      const digit = /^[0-9a-fA-F]$/.test(s[i] ?? "") ? parseInt(s[i]!, 16) : -1;
      if (digit < 0) return -1;
      value = value * 16 + digit;
    }
    return value;
  };

  function string(start: number): [string, number] {
    const begin = start - 1;
    let out = "", at = start;
    for (;;) {
      let next = at;
      for (; next < s.length; next++) {
        const char = s[next]!;
        if (char === '"' || char === "\\") break;
        if (char.codePointAt(0)! <= 0x1f) fail("Invalid control character at", next);
      }
      if (next >= s.length) fail("Unterminated string starting at", begin);
      out += s.slice(at, next).join("");
      next++;
      if (s[next - 1] === '"') return [out, next];
      if (next === s.length) fail("Unterminated string starting at", begin);
      const esc = s[next]!;
      if (esc !== "u") {
        const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (!(esc in simple)) fail("Invalid \\escape", next - 1);
        out += simple[esc];
        at = next + 1;
        continue;
      }
      next++;
      at = next + 4;
      if (at >= s.length) fail("Invalid \\uXXXX escape", next - 1);
      let code = hex(next);
      if (code < 0) fail("Invalid \\uXXXX escape", at - 5);
      if (code >= 0xd800 && code <= 0xdbff && at + 6 < s.length && s[at] === "\\" && s[at + 1] === "u") {
        const low = hex(at + 2);
        if (low < 0) fail("Invalid \\uXXXX escape", at + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
          at += 6;
        }
      }
      out += String.fromCodePoint(code);
    }
  }

  function number(start: number): [PyValue, number] {
    let i = start, float = false;
    const digit = (k: number) => (s[k] ?? "") >= "0" && (s[k] ?? "") <= "9";
    if (s[i] === "-") { i++; if (i > end) throw new StopScan(start); }
    if (s[i]! >= "1" && s[i]! <= "9") { i++; while (i <= end && digit(i)) i++; }
    else if (s[i] === "0") i++;
    else throw new StopScan(start);
    if (i < end && s[i] === "." && digit(i + 1)) { float = true; i += 2; while (i <= end && digit(i)) i++; }
    if (i < end && (s[i] === "e" || s[i] === "E")) {
      const back = i;
      i++;
      if (i < end && (s[i] === "-" || s[i] === "+")) i++;
      while (i <= end && digit(i)) i++;
      if (digit(i - 1)) float = true;
      else i = back;
    }
    const raw = s.slice(start, i).join("");
    if (float) {
      const value = Number(raw);
      return [store && Number.isInteger(value) ? new PyFloat(value) : value, i];
    }
    const digits = raw.replace("-", "").length;
    if (digits > MAX_INT_DIGITS) {
      throw new PyValueError(`Exceeds the limit (${MAX_INT_DIGITS} digits) for integer string conversion: value has ${digits} digits; use sys.set_int_max_str_digits() to increase the limit`);
    }
    const big = BigInt(raw);
    return [big >= -(2n ** 53n) && big <= 2n ** 53n ? Number(big) : big, i];
  }

  const word = (i: number, text: string) => s.slice(i, i + text.length).join("") === text && i + text.length - 1 < s.length;

  /** One value that isn't a container. */
  function scalar(i: number): [PyValue, number] {
    if (i >= s.length) throw new StopScan(i);
    switch (s[i]) {
      case '"': return string(i + 1);
      case "n": if (word(i, "null")) return [null, i + 4]; break;
      case "t": if (word(i, "true")) return [true, i + 4]; break;
      case "f": if (word(i, "false")) return [false, i + 5]; break;
      case "N": if (word(i, "NaN")) return [NaN, i + 3]; break;
      case "I": if (word(i, "Infinity")) return [Infinity, i + 8]; break;
      case "-": if (word(i, "-Infinity")) return [-Infinity, i + 9]; break;
    }
    return number(i);
  }

  type Open = { list: PyValue[] } | { dict: PyDict; key: string };
  const newDict = () => (store ? new Map() : Object.create(null)) as PyDict;
  const put = (dict: PyDict, key: string, value: PyValue) => {
    if (dict instanceof Map) dict.set(key, value);
    else dict[key] = value;
  };

  /** The C scanner's recursion, as a loop: the same checks in the same order. */
  function scan(start: number): [PyValue, number] {
    const stack: Open[] = [];
    let i = start;
    for (;;) {
      // Read one value at i, or open a container and read its first member.
      let value: PyValue;
      if (s[i] === "{" || s[i] === "[") {
        if (stack.length >= MAX_DEPTH) throw new Error("maximum recursion depth exceeded while decoding JSON");
        const isDict = s[i] === "{";
        i = skip(i + 1);
        if (isDict) {
          if (i <= end && s[i] === "}") { value = newDict(); i++; }
          else {
            if (i > end || s[i] !== '"') fail("Expecting property name enclosed in double quotes", i);
            const [key, afterKey] = string(i + 1);
            i = skip(afterKey);
            if (i > end || s[i] !== ":") fail("Expecting ':' delimiter", i);
            stack.push({ dict: newDict(), key });
            i = skip(i + 1);
            continue;
          }
        } else if (i <= end && s[i] === "]") { value = []; i++; }
        else { stack.push({ list: [] }); continue; }
      } else {
        [value, i] = scalar(i);
      }
      // Hand the value to the containers it closes, until one wants another member.
      for (;;) {
        const top = stack.at(-1);
        if (!top) return [value, i];
        if ("list" in top) top.list.push(value);
        else put(top.dict, top.key, value);
        i = skip(i);
        const close = "list" in top ? "]" : "}";
        if (i <= end && s[i] === close) {
          stack.pop();
          value = "list" in top ? top.list : top.dict;
          i++;
          continue;
        }
        if (i > end || s[i] !== ",") fail("Expecting ',' delimiter", i);
        const comma = i;
        i = skip(i + 1);
        if (i <= end && s[i] === close) fail(`Illegal trailing comma before end of ${"list" in top ? "array" : "object"}`, comma);
        if ("dict" in top) {
          if (i > end || s[i] !== '"') fail("Expecting property name enclosed in double quotes", i);
          const [key, afterKey] = string(i + 1);
          i = skip(afterKey);
          if (i > end || s[i] !== ":") fail("Expecting ':' delimiter", i);
          top.key = key;
          i = skip(i + 1);
        }
        break;
      }
    }
  }

  let value: PyValue, after: number;
  try {
    [value, after] = scan(skip(0));
  } catch (error) {
    if (error instanceof StopScan) return fail("Expecting value", error.index);
    throw error;
  }
  after = skip(after);
  if (after !== s.length) fail("Extra data", after);
  return value;
}
