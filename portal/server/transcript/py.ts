/** Python's str, re and json behavior where JavaScript's differs, for exact ports of the Python portal.
 *
 * Lengths and slices count code points, not UTF-16 units. Whitespace, `\w`, case mapping and
 * IGNORECASE come from tables read out of CPython (unicode-tables.ts): the JavaScript engine ships
 * another Unicode version and other rules (its `\s` has U+FEFF but not U+001C or U+0085, its `i`
 * doesn't match U+0130 or U+0131 to `i`, its `\b` is ASCII only, its `m` flag also breaks lines at
 * `\r`, U+2028 and U+2029, and its `$` never matches before a trailing newline).
 */
import { CASED, CASEFOLD, DIGITS, IGNORABLE, IGNORECASE, LOWER, PRINTABLE, SPACE, UPPER, WORD } from "./unicode-tables.ts";

type Ranges = readonly (readonly [number, number])[];
const hex = (c: number) => `\\u{${c.toString(16)}}`;
const klass = (ranges: Ranges) => ranges.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join("");
function inRanges(ranges: Ranges, c: number) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = ranges[mid]!;
    if (c < a) hi = mid - 1;
    else if (c > b) lo = mid + 1;
    else return true;
  }
  return false;
}
const withoutNewline = (ranges: Ranges): Ranges => ranges.flatMap(([a, b]) => (a <= 10 && 10 <= b ? ([[a, 9], [11, b]] as const).filter(([x, y]) => x <= y) : [[a, b] as const]));

// Pieces for building regexes (with the `u` flag) that match what the Python pattern matches.
/** `\s`, `\S`, `\w` and `[^\S\n]` as Python's re reads them in a str pattern. */
export const S = `[${klass(SPACE)}]`;
export const NOT_S = `[^${klass(SPACE)}]`;
export const W = `[${klass(WORD)}]`;
export const WORD_CLASS = klass(WORD);
export const SPACE_CLASS = klass(SPACE);
export const S_NO_NEWLINE = `[${klass(withoutNewline(SPACE))}]`;
/** `\A`; `$` without MULTILINE (the end, or just before a newline that ends the text). */
export const START = "(?<![\\s\\S])";
export const END = "(?=\\n?(?![\\s\\S]))";
/** `^` / `$` with MULTILINE, where only `\n` breaks lines. */
export const BOL = "(?:(?<![\\s\\S])|(?<=\\n))";
export const EOL = "(?=\\n|(?![\\s\\S]))";
const SYNTAX = new Set("\\^$.*+?()[]{}|/");
const escape = (ch: string) => (SYNTAX.has(ch) ? `\\${ch}` : ch);
/** A literal as Python's IGNORECASE matches it. */
export function ci(literal: string) {
  return Array.from(literal, (ch) => {
    const all = IGNORECASE[ch];
    return all ? `[${all.map(hex).join("")}]` : escape(ch);
  }).join("");
}
/** `[A-Za-z]` under IGNORECASE (it also takes U+0130, U+0131, U+017F and U+212A). */
export const ASCII_LETTER_CI = `[${[...new Set(Object.values(IGNORECASE).flat())].sort((a, b) => a - b).map(hex).join("")}]`;

// Errors. A ValueError's message is what the person reads; the rest are crashes (a 500 in Python).
export class PyValueError extends Error {
  override name = "ValueError";
}
/** A TypeError, AttributeError or KeyError in Python: the request fails, nothing is shown. */
export class PyCrash extends Error {
  override name = "Crash";
}
/** A ValueError raised inside a library Python calls (json, int, codecs): its text isn't ours to match. */
export class PyLibraryValueError extends PyValueError {}
export class PyOSError extends Error {
  override name = "OSError";
  constructor(readonly errno: number, message: string) {
    super(message);
  }
}

// Values as Python sees decoded JSON.
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Row = Record<string, unknown>;
/** A float read from JSON that JavaScript would print as an int (`4.0`): json.dumps writes it back as `4.0`. */
export class PyFloat {
  constructor(readonly value: number) {}
  /** JSON.stringify writes the number. */
  toJSON() {
    return this.value;
  }
}
/** A dict read from a JSON file: a Map, so integer-like keys keep their place as in Python. */
export type PyDict = Map<string, unknown>;
const isDict = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array) && !(value instanceof Map) && !(value instanceof PyFloat);
export const isMapping = (value: unknown): value is Row | PyDict => value instanceof Map || isDict(value);
export { isDict };
/** Python truthiness. */
export function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "" || value === 0n) return false;
  if (Array.isArray(value) || value instanceof Uint8Array) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (value instanceof PyFloat) return value.value !== 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}
/** A value Python calls a str method on: anything else crashes there. */
export function mustStr(value: unknown): string {
  if (typeof value !== "string") throw new PyCrash(`expected str, got ${typeof value}`);
  return value;
}
/** `(value or "")` followed by a str method. */
export const textOr = (value: unknown) => (truthy(value) ? mustStr(value) : "");
/** `value in {...}` for a set of str/None: a list or dict can't be hashed. */
export function inSet(value: unknown, set: ReadonlySet<string | null>) {
  if (Array.isArray(value) || isDict(value)) throw new PyCrash("unhashable type");
  return set.has(value === undefined ? null : (value as string));
}
/** `row.get(key)`: None when missing; anything but a dict has no `.get`. */
export function get(row: unknown, key: string): unknown {
  if (row instanceof Map) return row.has(key) ? row.get(key) : null;
  if (!isDict(row)) throw new PyCrash("not a dict");
  return Object.hasOwn(row, key) ? row[key] : null;
}
/** `for x in value`: a list's items, a dict's keys, a str's characters. */
export function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return Array.from(value);
  if (isDict(value)) return Object.keys(value);
  if (value instanceof Map) return [...value.keys()];
  throw new PyCrash("not iterable");
}
/** `row[key]`: a KeyError when missing. */
export function item(row: unknown, key: string): unknown {
  if (row instanceof Map && row.has(key)) return row.get(key);
  if (!isDict(row) || !Object.hasOwn(row, key)) throw new PyCrash(`KeyError ${key}`);
  return row[key];
}

// Code points.
export const pyLen = (text: string) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};
/** `text[start:end]` counting code points, with Python's negative and out-of-range indexes. */
export function pySlice(text: string, start?: number, end?: number) {
  const points = Array.from(text);
  const n = points.length;
  const at = (i: number | undefined, fallback: number) => (i === undefined ? fallback : i < 0 ? Math.max(0, n + i) : Math.min(i, n));
  const from = at(start, 0), to = at(end, n);
  return from < to ? points.slice(from, to).join("") : "";
}
/** `text.find(sub)` as a code point index. */
export function pyFind(text: string, sub: string) {
  const unit = text.indexOf(sub);
  return unit < 0 ? -1 : pyLen(text.slice(0, unit));
}
/** Python's str ordering (code points; JavaScript's `<` compares UTF-16 units). */
export function compareStr(a: string, b: string) {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

// Whitespace and lines.
const SPLIT = new RegExp(`${S}+`, "u");
const LEAD = new RegExp(`^${S}+`, "u");
const TRAIL = new RegExp(`${S}+$`, "u");
export const isSpace = (ch: string) => inRanges(SPACE, ch.codePointAt(0)!);
/** `str.split()`. */
export const pySplit = (text: string) => text.split(SPLIT).filter(Boolean);
/** `" ".join(text.split())`. */
export const squash = (text: string) => pySplit(text).join(" ");
/** `str.strip()` / `str.strip(chars)`. */
export function pyStrip(text: string, chars?: string) {
  if (chars === undefined) return text.replace(LEAD, "").replace(TRAIL, "");
  const drop = new Set(Array.from(chars));
  const points = Array.from(text);
  let a = 0, b = points.length;
  while (a < b && drop.has(points[a]!)) a++;
  while (b > a && drop.has(points[b - 1]!)) b--;
  return points.slice(a, b).join("");
}
export const pyRstrip = (text: string) => text.replace(TRAIL, "");
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
/** `str.splitlines()`. */
export function pySplitlines(text: string) {
  if (!text) return [];
  const lines = text.split(LINE_BREAK);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

// Case.
const lowerMap = new Map<number, string>(LOWER);
const upperMap = new Map<number, string>(UPPER);
const foldMap = new Map<number, string>(CASEFOLD);
const SIGMA = 0x3a3;
/** `str.lower()`, with its final-sigma rule. */
export function pyLower(text: string) {
  const points = Array.from(text, (ch) => ch.codePointAt(0)!);
  let out = "";
  for (let i = 0; i < points.length; i++) {
    const c = points[i]!;
    out += c === SIGMA ? (finalSigma(points, i) ? "\u03c2" : "\u03c3") : lowerMap.get(c) ?? String.fromCodePoint(c);
  }
  return out;
}
function finalSigma(points: number[], i: number) {
  let j = i - 1;
  while (j >= 0 && inRanges(IGNORABLE, points[j]!)) j--;
  if (j < 0 || !inRanges(CASED, points[j]!)) return false;
  j = i + 1;
  while (j < points.length && inRanges(IGNORABLE, points[j]!)) j++;
  return j === points.length || !inRanges(CASED, points[j]!);
}
const mapEach = (map: Map<number, string>) => (text: string) => Array.from(text, (ch) => map.get(ch.codePointAt(0)!) ?? ch).join("");
export const pyUpper = mapEach(upperMap);
export const pyCasefold = mapEach(foldMap);

// int(), str(), repr() and json.dumps().
const digitMap = new Map<number, number>(DIGITS);
/** `int(text)` for a str: whitespace around, a sign, any Unicode decimal digits, single `_` between digits. */
export function pyIntText(text: string): number {
  const points = Array.from(pyStrip(text));
  let i = 0, sign = 1;
  if (points[0] === "+" || points[0] === "-") sign = points[i++] === "-" ? -1 : 1;
  let value = 0, digits = 0, underscore = false;
  for (; i < points.length; i++) {
    const ch = points[i]!;
    if (ch === "_" && digits && !underscore) {
      underscore = true;
      continue;
    }
    const d = digitMap.get(ch.codePointAt(0)!);
    if (d === undefined) throw new PyLibraryValueError(`invalid literal for int() with base 10: ${pyRepr(text)}`);
    value = value * 10 + d;
    digits++;
    underscore = false;
  }
  if (!digits || underscore) throw new PyLibraryValueError(`invalid literal for int() with base 10: ${pyRepr(text)}`);
  return sign * value;
}
const escapeRepr = (c: number) => (c < 0x100 ? `\\x${c.toString(16).padStart(2, "0")}` : c < 0x10000 ? `\\u${c.toString(16).padStart(4, "0")}` : `\\U${c.toString(16).padStart(8, "0")}`);
/** `repr(text)` for a str. */
export function pyRepr(text: string) {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else out += inRanges(PRINTABLE, c) && !(c >= 0xd800 && c <= 0xdfff) ? ch : escapeRepr(c);
  }
  return out + quote;
}
/** `repr(number)`. A whole number reads as an int: decoded JSON can't tell 1 from 1.0, so cases
 * never pass a whole float where its repr would show. */
export function pyNumber(value: number) {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  if (Number.isInteger(value) && !Object.is(value, -0)) return BigInt(value).toString();
  // Both languages print the shortest round-tripping digits; only the layout differs.
  const [mantissa, exp] = value.toExponential().split("e") as [string, string];
  const e = Number(exp);
  if (e < -4 || e >= 16) return `${mantissa}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
  const fixed = Object.is(value, -0) ? "-0" : String(value);
  return fixed.includes(".") ? fixed : `${fixed}.0`;
}
function pyReprValue(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return pyNumber(value);
  if (typeof value === "string") return pyRepr(value);
  if (Array.isArray(value)) return `[${value.map(pyReprValue).join(", ")}]`;
  if (isDict(value)) return `{${Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyReprValue(v)}`).join(", ")}}`;
  throw new PyCrash(`no repr for ${typeof value}`);
}
/** `str(value)` / an f-string field, for decoded JSON. */
export const pyStr = (value: unknown) => (typeof value === "string" ? value : pyReprValue(value));
const jsonString = (text: string) => {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!, c = text.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c < 0x20 || c > 0x7e) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out + '"';
};
/** `json.dumps(value)` with its defaults (ASCII only, `", "` and `": "`). */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (value instanceof PyFloat) return `${pyNumber(value.value)}${Number.isInteger(value.value) && !Object.is(value.value, -0) && Math.abs(value.value) < 1e16 ? ".0" : ""}`;
  if (typeof value === "number") return Number.isNaN(value) ? "NaN" : !Number.isFinite(value) ? (value > 0 ? "Infinity" : "-Infinity") : pyNumber(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return jsonString(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(", ")}]`;
  if (isDict(value)) return `{${Object.entries(value).map(([k, v]) => `${jsonString(k)}: ${pyJsonDumps(v)}`).join(", ")}}`;
  if (value instanceof Map) return `{${[...value].map(([k, v]) => `${jsonString(k)}: ${pyJsonDumps(v)}`).join(", ")}}`;
  throw new PyCrash(`Object of type ${typeof value} is not JSON serializable`);
}

/** `json.loads(text)`: Python also reads NaN, Infinity and -Infinity, keeps lone surrogates, and
 * keeps a float's `.0`. Dicts come back as Maps. Anything it refuses is a ValueError. */
export function pyJsonLoads(text: string): unknown {
  let i = 0;
  const fail = (): never => {
    throw new PyLibraryValueError("Expecting value");
  };
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text[i]!)) i++;
  };
  const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
  function value(): unknown {
    ws();
    const ch = text[i];
    if (ch === '"') return string();
    if (ch === "{") return object();
    if (ch === "[") return array();
    for (const [word, v] of [["null", null], ["true", true], ["false", false], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (!m) return fail();
    i += m[0].length;
    const n = Number(m[0]);
    if (m[1] === undefined && m[2] === undefined) {
      if (!Number.isSafeInteger(n)) throw new PyCrash("int beyond 2**53: not representable");
      return n;
    }
    return Number.isInteger(n) || Object.is(n, -0) ? new PyFloat(n) : n;
  }
  function string() {
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length) fail();
      const ch = text[i]!;
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch.charCodeAt(0) < 0x20) fail();
      if (ch !== "\\") {
        out += ch;
        i++;
        continue;
      }
      const esc = text[i + 1];
      const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
      if (esc !== undefined && Object.hasOwn(simple, esc)) {
        out += simple[esc];
        i += 2;
      } else if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
      } else fail();
    }
  }
  function object() {
    i++;
    const out: PyDict = new Map();
    ws();
    if (text[i] === "}") {
      i++;
      return out;
    }
    for (;;) {
      ws();
      if (text[i] !== '"') fail();
      const key = string();
      ws();
      if (text[i++] !== ":") fail();
      out.set(key, value());
      ws();
      const sep = text[i++];
      if (sep === "}") return out;
      if (sep !== ",") fail();
    }
  }
  function array() {
    i++;
    const out: unknown[] = [];
    ws();
    if (text[i] === "]") {
      i++;
      return out;
    }
    for (;;) {
      out.push(value());
      ws();
      const sep = text[i++];
      if (sep === "]") return out;
      if (sep !== ",") fail();
    }
  }
  const result = value();
  ws();
  if (i !== text.length) fail();
  return result;
}

/** `x in container` for decoded JSON containers and sets. */
export function pyContains(container: unknown, x: unknown): boolean {
  if (typeof container === "string") {
    if (typeof x !== "string") throw new PyCrash("'in <string>' requires string as left operand");
    return container.includes(x);
  }
  if (container instanceof Set || container instanceof Map || isDict(container)) {
    if (Array.isArray(x) || isMapping(x) || x instanceof Set) throw new PyCrash("unhashable type");
    if (container instanceof Set) return container.has(x);
    if (typeof x !== "string") return false;
    return container instanceof Map ? container.has(x) : Object.hasOwn(container, x);
  }
  if (Array.isArray(container)) return container.some((v) => v === x || pyJsonDumps(v) === pyJsonDumps(x));
  throw new PyCrash("argument is not iterable");
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** `base64.b64decode(text, validate=True)`, or null where Python raises. */
export function strictBase64(text: string): Uint8Array | null {
  for (const ch of text) if (ch.codePointAt(0)! > 127) return null;
  if (text[0] === "=") return null;
  const out: number[] = [];
  let quad = 0, left = 0, pads = 0, padding = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "=") {
      padding = true;
      pads++;
      if (quad >= 2 && quad + pads >= 4) return i + 1 < text.length ? null : Uint8Array.from(out);
      continue;
    }
    const v = B64.indexOf(ch);
    if (v < 0 || padding) return null;
    if (quad === 0) [quad, left] = [1, v];
    else if (quad === 1) {
      out.push((left << 2) | (v >> 4));
      [quad, left] = [2, v & 0x0f];
    } else if (quad === 2) {
      out.push((left << 4) | (v >> 2));
      [quad, left] = [3, v & 0x03];
    } else {
      out.push((left << 6) | v);
      [quad, left] = [0, 0];
    }
  }
  return quad !== 0 || padding ? null : Uint8Array.from(out);
}
