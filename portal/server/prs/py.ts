/**
 * The slice of CPython 3.14 behaviour the PR tracker leans on, so the port gives the same results and
 * the same error messages as portal/dashboard/portal/prs.py for any JSON-shaped input.
 *
 * Values are plain JSON-shaped data: null (None), boolean (bool), number (int when whole, else float),
 * bigint (int past 2^53), string (str), array (list or tuple), plain object (dict), Uint8Array (bytes,
 * from SQLite BLOB columns). Python exceptions surface as PyError with the Python type name and message.
 */
import { CN_DELTA, DECIMAL_ZEROS, LOWER_FIX, OTHER_DIGITS, SIGMA_CLASS_FIX, UPPER_FIX } from "./unicode16.ts";

export class PyError extends Error {
  constructor(readonly type: string, message: string) {
    super(message);
    this.name = type;
  }
}

export type Dict = Record<string, unknown>;
const ERR = (type: string, message: string) => new PyError(type, message);

// --- Character classes, as Python 3.14 (Unicode 16) sees them ---

const cls = (ranges: ReadonlyArray<readonly [number, number]>) =>
  ranges.map(([a, b]) => (a === b ? `\\u{${a.toString(16)}}` : `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`)).join("");
const NEW_IN_ICU = cls(CN_DELTA);
/** Python `\w` and `\d` for str patterns, as v-flag class bodies. */
export const WORD = `[\\p{L}\\p{N}_]--[${NEW_IN_ICU}]`;
export const DIGIT = `\\p{Nd}--[${NEW_IN_ICU}]`;
const SPACE_RE = /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/u;
const PRINTABLE_RE = new RegExp(`^(?:[^\\p{C}\\p{Z}${NEW_IN_ICU}]| )$`, "v");
const DIGIT_RE = new RegExp(`^[${DIGIT}]$`, "v");
const CASE_IGNORABLE_RE = /^\p{Case_Ignorable}$/u;
const CASED_RE = /^\p{Cased}$/u;

export const isSpace = (ch: string) => SPACE_RE.test(ch);

function decimalValue(cp: number): number {
  let zero = -1;
  for (const z of DECIMAL_ZEROS) if (z <= cp && cp - z < 10) zero = z;
  return cp - zero;
}

/** Python's str.strip() with no argument. */
export function strip(text: string): string {
  const cps = [...text];
  let a = 0;
  let b = cps.length;
  while (a < b && isSpace(cps[a]!)) a++;
  while (b > a && isSpace(cps[b - 1]!)) b--;
  return cps.slice(a, b).join("");
}

function sigmaClass(cp: number): number {
  const fix = SIGMA_CLASS_FIX[cp];
  if (fix !== undefined) return fix;
  const ch = String.fromCodePoint(cp);
  return CASE_IGNORABLE_RE.test(ch) ? 3 : CASED_RE.test(ch) ? 1 : 2;
}

function lowerStr(text: string): string {
  const cps = [...text].map(c => c.codePointAt(0)!);
  let out = "";
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]!;
    if (cp === 0x3a3) {
      let j = i - 1;
      while (j >= 0 && sigmaClass(cps[j]!) === 3) j--;
      let final = j >= 0 && sigmaClass(cps[j]!) === 1;
      if (final && i + 1 < cps.length) {
        let k = i + 1;
        while (k < cps.length && sigmaClass(cps[k]!) === 3) k++;
        final = k === cps.length || sigmaClass(cps[k]!) !== 1;
      }
      out += final ? "\u03c2" : "\u03c3";
      continue;
    }
    const fix = LOWER_FIX[cp];
    out += fix !== undefined ? String.fromCodePoint(fix) : String.fromCodePoint(cp).toLowerCase();
  }
  return out;
}

function upperStr(text: string): string {
  let out = "";
  for (const ch of text) {
    const fix = UPPER_FIX[ch.codePointAt(0)!];
    out += fix !== undefined ? String.fromCodePoint(fix) : ch.toUpperCase();
  }
  return out;
}

// --- Types, truth, str() and repr() ---

const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;
export const isDict = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v) && !isBytes(v);
export const isStr = (v: unknown): v is string => typeof v === "string";
export const isList = (v: unknown): v is unknown[] => Array.isArray(v);
/** isinstance(v, int), which bool satisfies too. */
export const isInt = (v: unknown) => typeof v === "bigint" || typeof v === "boolean" || (typeof v === "number" && Number.isInteger(v));

export function typeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "bigint") return "int";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  if (isBytes(v)) return "bytes";
  return "dict";
}

export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "" || v === 0n) return false;
  if (Array.isArray(v) || isBytes(v)) return v.length > 0;
  if (isDict(v)) return Object.keys(v).length > 0;
  return true;
}

/** `a or b`. */
export const or = <A, B>(a: A, b: B): A | B => (truthy(a) ? a : b);

function floatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, expText] = x.toExponential().split("e") as [string, string];
  const exp = Number(expText);
  const neg = mant.startsWith("-");
  const digits = mant.replace("-", "").replace(".", "");
  let body: string;
  if (exp < -4 || exp >= 16) {
    body = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    body += `e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  } else if (exp < 0) {
    body = `0.${"0".repeat(-exp - 1)}${digits}`;
  } else if (digits.length > exp + 1) {
    body = `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
  } else {
    body = `${digits}${"0".repeat(exp + 1 - digits.length)}.0`;
  }
  return neg ? `-${body}` : body;
}

function numberStr(v: number): string {
  return Number.isInteger(v) ? BigInt(v).toString() : floatRepr(v);
}

function strRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp < 0x7f) out += ch;
    else if (cp >= 0xd800 && cp <= 0xdfff) out += `\\u${cp.toString(16)}`;
    else if (PRINTABLE_RE.test(ch)) out += ch;
    else if (cp <= 0xff) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else out += `\\U${cp.toString(16).padStart(8, "0")}`;
  }
  return out + quote;
}

function bytesRepr(b: Uint8Array): string {
  const hasSingle = b.includes(0x27);
  const quote = hasSingle && !b.includes(0x22) ? '"' : "'";
  let out = `b${quote}`;
  for (const c of b) {
    const ch = String.fromCharCode(c);
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (c < 0x20 || c >= 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out + quote;
}

export function repr(v: unknown): string {
  if (isStr(v)) return strRepr(v);
  if (Array.isArray(v)) return `[${v.map(repr).join(", ")}]`;
  if (isDict(v)) return `{${Object.entries(v).map(([k, x]) => `${strRepr(k)}: ${repr(x)}`).join(", ")}}`;
  return str(v);
}

/** Python str(). */
export function str(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return numberStr(v);
  if (typeof v === "string") return v;
  if (isBytes(v)) return bytesRepr(v);
  return repr(v);
}

/** Python repr() of a tuple, for KeyError messages on tuple keys. */
export const tupleRepr = (items: unknown[]) => (items.length === 1 ? `(${repr(items[0])},)` : `(${items.map(repr).join(", ")})`);

// --- Hashing, equality and ordering ---

/** A canonical key for a hashable Python value (1 == 1.0 == True hash alike). Arrays are lists, so unhashable. */
export function hashKey(v: unknown, use: "dict key" | "set element" = "dict key", outer?: string): string {
  if (v === null || v === undefined) return "n";
  if (typeof v === "boolean") return `#${v ? 1 : 0}`;
  if (typeof v === "number") return Number.isNaN(v) ? "#nan" : Number.isInteger(v) ? `#${BigInt(v)}` : `#${v}`;
  if (typeof v === "bigint") return `#${v}`;
  if (typeof v === "string") return `s${v}`;
  if (isBytes(v)) return `b${[...v].join(",")}`;
  const inner = typeName(v);
  throw ERR("TypeError", `cannot use '${outer ?? inner}' as a ${use} (unhashable type: '${inner}')`);
}

/** The key of a tuple (a, b, ...) used as a dict key or set element. */
export const tupleKey = (items: unknown[], use: "dict key" | "set element" = "dict key") =>
  `t(${items.map(item => hashKey(item, use, "tuple")).join("\u0000")})`;

/** A dict (insertion ordered, Python hashing) keyed by any hashable value. */
export class PyDict<V> {
  private readonly map = new Map<string, [unknown, V]>();
  static key(k: unknown) {
    return hashKey(k);
  }
  has(k: unknown) {
    return this.map.has(hashKey(k));
  }
  get(k: unknown): V | undefined {
    return this.map.get(hashKey(k))?.[1];
  }
  /** d[k], raising KeyError. */
  at(k: unknown): V {
    const hit = this.map.get(hashKey(k));
    if (!hit) throw ERR("KeyError", repr(k));
    return hit[1];
  }
  set(k: unknown, v: V) {
    const h = hashKey(k);
    const hit = this.map.get(h);
    if (hit) hit[1] = v;
    else this.map.set(h, [k, v]);
  }
  setdefault(k: unknown, v: V): V {
    const h = hashKey(k);
    const hit = this.map.get(h);
    if (hit) return hit[1];
    this.map.set(h, [k, v]);
    return v;
  }
  get size() {
    return this.map.size;
  }
  keys() {
    return [...this.map.values()].map(([k]) => k);
  }
  values() {
    return [...this.map.values()].map(([, v]) => v);
  }
  entries() {
    return [...this.map.values()];
  }
}

/** A dict keyed by tuples. */
export class TupleDict<V> {
  private readonly map = new Map<string, V>();
  get(items: unknown[]) {
    return this.map.get(tupleKey(items));
  }
  set(items: unknown[], v: V) {
    this.map.set(tupleKey(items), v);
  }
}

/** How json.dumps writes a dict key. */
export function jsonKey(k: unknown): string {
  if (isStr(k)) return k;
  if (k === null || k === undefined) return "null";
  if (typeof k === "boolean") return k ? "true" : "false";
  if (typeof k === "number" || typeof k === "bigint") return jsonDumps(k);
  throw ERR("TypeError", `keys must be str, int, float, bool or None, not ${typeName(k)}`);
}

/** A PyDict as the plain object json.dumps would write. */
export function toObject<V>(d: PyDict<V>): Record<string, V> {
  return Object.fromEntries(d.entries().map(([k, v]) => [jsonKey(k), v]));
}

const numeric = (v: unknown): v is number | bigint | boolean => typeof v === "number" || typeof v === "bigint" || typeof v === "boolean";
const num = (v: number | bigint | boolean): number | bigint => (typeof v === "boolean" ? (v ? 1 : 0) : v);

/** Python ==, with JSON's single NaN object counting as equal to itself inside containers. */
export function eq(a: unknown, b: unknown, inContainer = false): boolean {
  if (numeric(a) && numeric(b)) {
    const x = num(a), y = num(b);
    if (inContainer && typeof x === "number" && typeof y === "number" && Number.isNaN(x) && Number.isNaN(y)) return true;
    // eslint-disable-next-line eqeqeq
    return x == y;
  }
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (isStr(a) || isStr(b)) return a === b;
  if (isBytes(a) || isBytes(b)) return isBytes(a) && isBytes(b) && a.length === b.length && a.every((x, i) => x === b[i]);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i], true));
  }
  if (isDict(a) && isDict(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every(k => Object.hasOwn(b, k) && eq(a[k], b[k], true));
  }
  return false;
}

function cmpCodePoints(a: string, b: string): number {
  const x = [...a], y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

type Op = "<" | ">" | "<=" | ">=";
const flip: Record<Op, Op> = { "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
function holds(d: number, op: Op) {
  return op === "<" ? d < 0 : op === ">" ? d > 0 : op === "<=" ? d <= 0 : d >= 0;
}

/** Python's `a <op> b` for the types JSON and SQLite produce. */
export function compare(a: unknown, op: Op, b: unknown): boolean {
  if (numeric(a) && numeric(b)) {
    const x = num(a), y = num(b);
    return op === "<" ? x < y : op === ">" ? x > y : op === "<=" ? x <= y : x >= y;
  }
  if (isStr(a) && isStr(b)) return holds(cmpCodePoints(a, b), op);
  if (isBytes(a) && isBytes(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return holds(a[i]! - b[i]!, op);
    return holds(a.length - b.length, op);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (!eq(a[i], b[i], true)) return compare(a[i], op, b[i]);
    }
    return holds(a.length - b.length, op);
  }
  void flip;
  throw ERR("TypeError", `'${op}' not supported between instances of '${typeName(a)}' and '${typeName(b)}'`);
}

const lt = (a: unknown, b: unknown) => compare(a, "<", b);

// --- Containers ---

/** d.get(k, default), with Python's errors for a non-dict receiver or an unhashable key. */
export function get(d: unknown, key: unknown, dflt: unknown = null): unknown {
  if (!isDict(d)) throw ERR("AttributeError", `'${typeName(d)}' object has no attribute 'get'`);
  if (!isStr(key)) {
    hashKey(key, "dict key");
    return dflt; // JSON dicts only hold str keys, so a hashable non-str key is never present
  }
  return Object.hasOwn(d, key) ? d[key] : dflt;
}

/** o[k]. */
export function at(o: unknown, key: unknown): unknown {
  if (isDict(o)) {
    if (isStr(key) && Object.hasOwn(o, key)) return o[key];
    hashKey(key, "dict key");
    throw ERR("KeyError", repr(key));
  }
  if (Array.isArray(o) || isStr(o) || isBytes(o)) {
    const kind = Array.isArray(o) ? "list" : isStr(o) ? "string" : "index";
    if (!isInt(key)) {
      if (Array.isArray(o)) throw ERR("TypeError", `list indices must be integers or slices, not ${typeName(key)}`);
      if (isStr(o)) throw ERR("TypeError", `string indices must be integers, not '${typeName(key)}'`);
      throw ERR("TypeError", `byte indices must be integers or slices, not ${typeName(key)}`);
    }
    const items: unknown[] = isStr(o) ? [...o] : [...o];
    let i = Number(num(key as number | bigint | boolean));
    if (i < 0) i += items.length;
    if (i < 0 || i >= items.length) throw ERR("IndexError", `${kind} index out of range`);
    return items[i];
  }
  throw ERR("TypeError", `'${typeName(o)}' object is not subscriptable`);
}

/** o[a:b] with non-negative or missing bounds. */
export function slice(o: unknown, start: number | null, stop: number | null): unknown {
  if (isStr(o)) return [...o].slice(start ?? 0, stop ?? undefined).join("");
  if (Array.isArray(o)) return o.slice(start ?? 0, stop ?? undefined);
  if (isBytes(o)) return o.slice(start ?? 0, stop ?? undefined);
  if (isDict(o)) throw ERR("KeyError", `slice(${start ?? "None"}, ${stop ?? "None"}, None)`);
  throw ERR("TypeError", `'${typeName(o)}' object is not subscriptable`);
}

/** iter(o): list items, dict keys, str code points. */
export function iter(o: unknown): unknown[] {
  if (Array.isArray(o)) return o;
  if (isDict(o)) return Object.keys(o);
  if (isStr(o)) return [...o];
  if (isBytes(o)) return [...o];
  throw ERR("TypeError", `'${typeName(o)}' object is not iterable`);
}

export function len(o: unknown): number {
  if (isStr(o)) return [...o].length;
  if (Array.isArray(o) || isBytes(o)) return o.length;
  if (isDict(o)) return Object.keys(o).length;
  throw ERR("TypeError", `object of type '${typeName(o)}' has no len()`);
}

/** `needle in hay`. */
export function contains(hay: unknown, needle: unknown): boolean {
  if (isStr(hay)) {
    if (!isStr(needle)) throw ERR("TypeError", `'in <string>' requires string as left operand, not ${typeName(needle)}`);
    return strFind(hay, needle) >= 0;
  }
  if (isBytes(hay)) {
    if (!isBytes(needle)) throw ERR("TypeError", `a bytes-like object is required, not '${typeName(needle)}'`);
    outer: for (let i = 0; i + needle.length <= hay.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return true;
    }
    return false;
  }
  if (Array.isArray(hay)) return hay.some(x => eq(x, needle, true));
  if (isDict(hay)) {
    hashKey(needle, "dict key");
    return isStr(needle) && Object.hasOwn(hay, needle);
  }
  throw ERR("TypeError", `argument of type '${typeName(hay)}' is not a container or iterable`);
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** Index of a code-point-aligned occurrence (Python never matches half a surrogate pair). */
function strFind(hay: string, needle: string): number {
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    const splitsStart = i > 0 && isHigh(hay.charCodeAt(i - 1)) && isLow(hay.charCodeAt(i));
    const splitsEnd = end < hay.length && end > 0 && isHigh(hay.charCodeAt(end - 1)) && isLow(hay.charCodeAt(end));
    if (!splitsStart && !splitsEnd) return i;
  }
  return -1;
}

// --- str methods, with AttributeError on a non-str receiver ---

function needStr(o: unknown, method: string): string {
  if (!isStr(o)) throw ERR("AttributeError", `'${typeName(o)}' object has no attribute '${method}'`);
  return o;
}
export const lower = (o: unknown) => lowerStr(needStr(o, "lower"));
export const upper = (o: unknown) => upperStr(needStr(o, "upper"));
export function startswith(o: unknown, prefix: string): boolean {
  const s = needStr(o, "startswith");
  return s.startsWith(prefix) && !(s.length > prefix.length && prefix.length > 0 && isHigh(s.charCodeAt(prefix.length - 1)) && isLow(s.charCodeAt(prefix.length)));
}
export function endswith(o: unknown, suffix: string): boolean {
  const s = needStr(o, "endswith");
  const at0 = s.length - suffix.length;
  return s.endsWith(suffix) && !(at0 > 0 && suffix.length > 0 && isHigh(s.charCodeAt(at0 - 1)) && isLow(s.charCodeAt(at0)));
}
export function replaceAll(o: unknown, from: string, to: string): string {
  const s = needStr(o, "replace");
  let out = "";
  let rest = s;
  for (let i = strFind(rest, from); i >= 0 && from; i = strFind(rest, from)) {
    out += rest.slice(0, i) + to;
    rest = rest.slice(i + from.length);
  }
  return out + rest;
}
export function removeprefix(o: unknown, prefix: string): string {
  const s = needStr(o, "removeprefix");
  return startswith(s, prefix) ? s.slice(prefix.length) : s;
}
/** s.split(sep, 1) for a non-empty separator. */
export function split1(o: unknown, sep: string): string[] {
  const s = needStr(o, "split");
  const i = strFind(s, sep);
  return i < 0 ? [s] : [s.slice(0, i), s.slice(i + sep.length)];
}
/** s.partition(sep). */
export function partition(o: unknown, sep: string): [string, string, string] {
  const s = needStr(o, "partition");
  const i = strFind(s, sep);
  return i < 0 ? [s, "", ""] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}
/** sep.join(items). */
export function join(sep: string, items: unknown): string {
  const list = iter(items);
  list.forEach((x, i) => {
    if (!isStr(x)) throw ERR("TypeError", `sequence item ${i}: expected str instance, ${typeName(x)} found`);
  });
  return (list as string[]).join(sep);
}

// --- Numbers ---

/** Python int() on the types JSON and SQLite produce. */
export function toInt(v: unknown): number | bigint {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (Number.isNaN(v)) throw ERR("ValueError", "cannot convert float NaN to integer");
    if (!Number.isFinite(v)) throw ERR("OverflowError", "cannot convert float infinity to integer");
    return normInt(BigInt(Math.trunc(v)));
  }
  if (isStr(v)) return parseIntText(v);
  if (isBytes(v)) return parseIntText(new TextDecoder("latin1").decode(v), v);
  throw ERR("TypeError", `int() argument must be a string, a bytes-like object or a real number, not '${typeName(v)}'`);
}

/** Small ints as number, the rest as bigint. */
export const normInt = (n: bigint): number | bigint => (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n);

function asciiDigits(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isSpace(ch)) out += " ";
    else if (cp >= 128 && DIGIT_RE.test(ch)) out += String(decimalValue(cp));
    else out += cp < 128 ? ch : "?";
  }
  return out;
}

function parseIntText(text: string, original: unknown = text): number | bigint {
  const ascii = isBytes(original) ? text : asciiDigits(text);
  const m = /^[ \t\n\v\f\r]*([+-]?)(\d(?:_?\d)*)[ \t\n\v\f\r]*$/.exec(ascii);
  if (!m) {
    const shown = [...repr(original)].slice(0, 200).join("");
    throw ERR("ValueError", `invalid literal for int() with base 10: ${shown}`);
  }
  const digits = m[2]!.replaceAll("_", "");
  if (digits.length > 4300) {
    throw ERR("ValueError", `Exceeds the limit (4300 digits) for integer string conversion: value has ${digits.length} digits; use sys.set_int_max_str_digits() to increase the limit`);
  }
  const n = BigInt(digits);
  return normInt(m[1] === "-" ? -n : n);
}

/** Python float(). */
export function toFloat(v: unknown): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (typeof v === "bigint") {
    const x = Number(v);
    if (!Number.isFinite(x)) throw ERR("OverflowError", "int too large to convert to float");
    return x;
  }
  if (isStr(v)) {
    const s = asciiDigits(v).replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
    const d = "\\d(?:_?\\d)*";
    const m = new RegExp(`^[+-]?(?:(?:${d}(?:\\.(?:${d})?)?|\\.${d})(?:[eE][+-]?${d})?|inf|infinity|nan)$`, "i").exec(s);
    if (!m) throw ERR("ValueError", `could not convert string to float: ${repr(v)}`);
    const t = s.replaceAll("_", "").toLowerCase();
    if (t.endsWith("nan")) return Number.NaN;
    if (t.endsWith("inf") || t.endsWith("infinity")) return t.startsWith("-") ? -Infinity : Infinity;
    return Number(t);
  }
  throw ERR("TypeError", `float() argument must be a string or a real number, not '${typeName(v)}'`);
}

/** Python `a + b` for the operand types the tracker adds. */
export function add(a: unknown, b: unknown): unknown {
  if (numeric(a) && numeric(b)) {
    const x = num(a), y = num(b);
    if (typeof x === "bigint" || typeof y === "bigint") {
      if (typeof x === "number" && !Number.isInteger(x)) return x + Number(y);
      if (typeof y === "number" && !Number.isInteger(y)) return Number(x) + y;
      return normInt(BigInt(x) + BigInt(y));
    }
    const sum = x + y;
    return Number.isInteger(x) && Number.isInteger(y) && !Number.isSafeInteger(sum) ? normInt(BigInt(x) + BigInt(y)) : sum;
  }
  if (isStr(a)) {
    if (isStr(b)) return a + b;
    throw ERR("TypeError", `can only concatenate str (not "${typeName(b)}") to str`);
  }
  if (isBytes(a) && isBytes(b)) return new Uint8Array([...a, ...b]);
  if (isBytes(a)) throw ERR("TypeError", `can't concat ${typeName(b)} to bytes`);
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (Array.isArray(a)) throw ERR("TypeError", `can only concatenate list (not "${typeName(b)}") to list`);
  throw ERR("TypeError", `unsupported operand type(s) for +: '${typeName(a)}' and '${typeName(b)}'`);
}

/** Python `a - b` for numbers. */
export function sub(a: unknown, b: unknown): number {
  if (numeric(a) && numeric(b)) return Number(num(a)) - Number(num(b));
  throw ERR("TypeError", `unsupported operand type(s) for -: '${typeName(a)}' and '${typeName(b)}'`);
}

/** round(x, 2): exact half-even rounding of the binary value, as CPython does. */
export function round2(x: number): number {
  if (!Number.isFinite(x) || Math.abs(x) >= 2 ** 52) return x;
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x);
  const bits = buf.getBigUint64(0);
  const exp = Number((bits >> 52n) & 0x7ffn);
  let mant = bits & ((1n << 52n) - 1n);
  let e2 = exp - 1075;
  if (exp === 0) e2 = -1074;
  else mant |= 1n << 52n;
  const neg = x < 0;
  // x * 100 = mant * 100 * 2^e2
  const scaled = mant * 100n;
  let n: bigint;
  if (e2 >= 0) n = scaled << BigInt(e2);
  else {
    const den = 1n << BigInt(-e2);
    n = scaled / den;
    const rem = scaled % den;
    if (rem * 2n > den || (rem * 2n === den && n % 2n === 1n)) n += 1n;
  }
  const out = Number(n) / 100;
  return neg ? -out : out;
}

/** max(a, b) with two arguments. */
export const max2 = (a: unknown, b: unknown) => (compare(b, ">", a) ? b : a);

// --- Sorting: CPython's timsort, so comparison order (and so which TypeError) matches ---

const MIN_GALLOP = 7;

class TimSort<T> {
  minGallop = MIN_GALLOP;
  pending: Array<{ base: number; len: number; power: number }> = [];
  constructor(readonly keys: unknown[], readonly vals: T[]) {}

  swap(i: number, j: number) {
    [this.keys[i], this.keys[j]] = [this.keys[j], this.keys[i]];
    [this.vals[i], this.vals[j]] = [this.vals[j]!, this.vals[i]!];
  }
  reverse(lo: number, hi: number) {
    for (hi--; lo < hi; lo++, hi--) this.swap(lo, hi);
  }

  countRun(lo: number, nremaining: number): number {
    const k = this.keys;
    let n = 1;
    for (; n < nremaining; n++) if (lt(k[lo + n], k[lo + n - 1])) break;
    if (n === nremaining) return n;
    if (n > 1) {
      if (lt(k[lo], k[lo + n - 1])) return n;
      this.reverse(lo, lo + n);
    }
    n++;
    let neq = 0;
    const reverseLastNeq = () => {
      if (neq) {
        neq++;
        this.reverse(lo + n - neq, lo + n);
        neq = 0;
      }
    };
    for (; n < nremaining; n++) {
      if (lt(k[lo + n], k[lo + n - 1])) reverseLastNeq();
      else if (lt(k[lo + n - 1], k[lo + n])) break;
      else neq++;
    }
    reverseLastNeq();
    this.reverse(lo, lo + n);
    for (; n < nremaining; n++) if (lt(k[lo + n], k[lo + n - 1])) break;
    return n;
  }

  binarySort(lo: number, n: number, ok: number) {
    const k = this.keys, v = this.vals;
    if (!ok) ok++;
    for (; ok < n; ok++) {
      let L = 0, R = ok;
      const pivot = k[lo + ok], pv = v[lo + ok]!;
      do {
        const M = (L + R) >> 1;
        if (lt(pivot, k[lo + M])) R = M;
        else L = M + 1;
      } while (L < R);
      for (let M = ok; M > L; M--) {
        k[lo + M] = k[lo + M - 1];
        v[lo + M] = v[lo + M - 1]!;
      }
      k[lo + L] = pivot;
      v[lo + L] = pv;
    }
  }

  static gallopLeft(key: unknown, a: unknown[], base: number, n: number, hint: number): number {
    let lastofs = 0, ofs = 1;
    if (lt(a[base + hint], key)) {
      const maxofs = n - hint;
      while (ofs < maxofs) {
        if (lt(a[base + hint + ofs], key)) { lastofs = ofs; ofs = (ofs << 1) + 1; } else break;
      }
      if (ofs > maxofs) ofs = maxofs;
      lastofs += hint;
      ofs += hint;
    } else {
      const maxofs = hint + 1;
      while (ofs < maxofs) {
        if (lt(a[base + hint - ofs], key)) break;
        lastofs = ofs;
        ofs = (ofs << 1) + 1;
      }
      if (ofs > maxofs) ofs = maxofs;
      const k = lastofs;
      lastofs = hint - ofs;
      ofs = hint - k;
    }
    lastofs++;
    while (lastofs < ofs) {
      const m = lastofs + ((ofs - lastofs) >> 1);
      if (lt(a[base + m], key)) lastofs = m + 1;
      else ofs = m;
    }
    return ofs;
  }

  static gallopRight(key: unknown, a: unknown[], base: number, n: number, hint: number): number {
    let lastofs = 0, ofs = 1;
    if (lt(key, a[base + hint])) {
      const maxofs = hint + 1;
      while (ofs < maxofs) {
        if (lt(key, a[base + hint - ofs])) { lastofs = ofs; ofs = (ofs << 1) + 1; } else break;
      }
      if (ofs > maxofs) ofs = maxofs;
      const k = lastofs;
      lastofs = hint - ofs;
      ofs = hint - k;
    } else {
      const maxofs = n - hint;
      while (ofs < maxofs) {
        if (lt(key, a[base + hint + ofs])) break;
        lastofs = ofs;
        ofs = (ofs << 1) + 1;
      }
      if (ofs > maxofs) ofs = maxofs;
      lastofs += hint;
      ofs += hint;
    }
    lastofs++;
    while (lastofs < ofs) {
      const m = lastofs + ((ofs - lastofs) >> 1);
      if (lt(key, a[base + m])) ofs = m;
      else lastofs = m + 1;
    }
    return ofs;
  }

  mergeLo(pa: number, na: number, pb: number, nb: number) {
    const K = this.keys, V = this.vals;
    const ak = K.slice(pa, pa + na), av = V.slice(pa, pa + na);
    let dest = pa, ia = 0, ib = pb;
    K[dest] = K[ib]; V[dest++] = V[ib++]!;
    nb--;
    const finish = () => {
      for (let j = 0; j < na; j++) { K[dest + j] = ak[ia + j]; V[dest + j] = av[ia + j]!; }
    };
    const copyB = () => {
      for (let j = 0; j < nb; j++) { K[dest + j] = K[ib + j]; V[dest + j] = V[ib + j]!; }
      K[dest + nb] = ak[ia]; V[dest + nb] = av[ia]!;
    };
    try {
      if (nb === 0) return finish();
      if (na === 1) return copyB();
      let minGallop = this.minGallop;
      for (;;) {
        let acount = 0, bcount = 0;
        for (;;) {
          if (lt(K[ib], ak[ia])) {
            K[dest] = K[ib]; V[dest++] = V[ib++]!;
            bcount++; acount = 0;
            if (--nb === 0) return finish();
            if (bcount >= minGallop) break;
          } else {
            K[dest] = ak[ia]; V[dest++] = av[ia++]!;
            acount++; bcount = 0;
            if (--na === 1) return copyB();
            if (acount >= minGallop) break;
          }
        }
        minGallop++;
        do {
          minGallop -= minGallop > 1 ? 1 : 0;
          this.minGallop = minGallop;
          let k = TimSort.gallopRight(K[ib], ak, ia, na, 0);
          acount = k;
          if (k) {
            for (let j = 0; j < k; j++) { K[dest + j] = ak[ia + j]; V[dest + j] = av[ia + j]!; }
            dest += k; ia += k; na -= k;
            if (na === 1) return copyB();
            if (na === 0) return finish();
          }
          K[dest] = K[ib]; V[dest++] = V[ib++]!;
          if (--nb === 0) return finish();
          k = TimSort.gallopLeft(ak[ia], K, ib, nb, 0);
          bcount = k;
          if (k) {
            for (let j = 0; j < k; j++) { K[dest + j] = K[ib + j]; V[dest + j] = V[ib + j]!; }
            dest += k; ib += k; nb -= k;
            if (nb === 0) return finish();
          }
          K[dest] = ak[ia]; V[dest++] = av[ia++]!;
          if (--na === 1) return copyB();
        } while (acount >= MIN_GALLOP || bcount >= MIN_GALLOP);
        minGallop++;
        this.minGallop = minGallop;
      }
    } catch (error) {
      finish();
      throw error;
    }
  }

  mergeHi(pa: number, na: number, pb: number, nb: number) {
    const K = this.keys, V = this.vals;
    const bk = K.slice(pb, pb + nb), bv = V.slice(pb, pb + nb);
    let dest = pb + nb - 1, ia = pa + na - 1, ib = nb - 1;
    K[dest] = K[ia]; V[dest--] = V[ia--]!;
    na--;
    const finish = () => {
      for (let j = 0; j < nb; j++) { K[dest - (nb - 1) + j] = bk[j]; V[dest - (nb - 1) + j] = bv[j]!; }
    };
    const copyA = () => {
      dest -= na; ia -= na;
      for (let j = na; j >= 1; j--) { K[dest + j] = K[ia + j]; V[dest + j] = V[ia + j]!; }
      K[dest] = bk[ib]; V[dest] = bv[ib]!;
    };
    try {
      if (na === 0) return finish();
      if (nb === 1) return copyA();
      let minGallop = this.minGallop;
      for (;;) {
        let acount = 0, bcount = 0;
        for (;;) {
          if (lt(bk[ib], K[ia])) {
            K[dest] = K[ia]; V[dest--] = V[ia--]!;
            acount++; bcount = 0;
            if (--na === 0) return finish();
            if (acount >= minGallop) break;
          } else {
            K[dest] = bk[ib]; V[dest--] = bv[ib--]!;
            bcount++; acount = 0;
            if (--nb === 1) return copyA();
            if (bcount >= minGallop) break;
          }
        }
        minGallop++;
        do {
          minGallop -= minGallop > 1 ? 1 : 0;
          this.minGallop = minGallop;
          let k = TimSort.gallopRight(bk[ib], K, pa, na, na - 1);
          k = na - k;
          acount = k;
          if (k) {
            dest -= k; ia -= k;
            for (let j = k; j >= 1; j--) { K[dest + j] = K[ia + j]; V[dest + j] = V[ia + j]!; }
            na -= k;
            if (na === 0) return finish();
          }
          K[dest] = bk[ib]; V[dest--] = bv[ib--]!;
          if (--nb === 1) return copyA();
          k = TimSort.gallopLeft(K[ia], bk, 0, nb, nb - 1);
          k = nb - k;
          bcount = k;
          if (k) {
            dest -= k; ib -= k;
            for (let j = 1; j <= k; j++) { K[dest + j] = bk[ib + j]; V[dest + j] = bv[ib + j]!; }
            nb -= k;
            if (nb === 1) return copyA();
            if (nb === 0) return finish();
          }
          K[dest] = K[ia]; V[dest--] = V[ia--]!;
          if (--na === 0) return finish();
        } while (acount >= MIN_GALLOP || bcount >= MIN_GALLOP);
        minGallop++;
        this.minGallop = minGallop;
      }
    } catch (error) {
      finish();
      throw error;
    }
  }

  mergeAt(i: number) {
    const p = this.pending;
    let pa = p[i]!.base, na = p[i]!.len;
    const pb = p[i + 1]!.base;
    let nb = p[i + 1]!.len;
    p[i]!.len = na + nb;
    if (i === p.length - 3) p[i + 1] = p[i + 2]!;
    p.pop();
    const k = TimSort.gallopRight(this.keys[pb], this.keys, pa, na, 0);
    pa += k;
    na -= k;
    if (na === 0) return;
    nb = TimSort.gallopLeft(this.keys[pa + na - 1], this.keys, pb, nb, nb - 1);
    if (nb <= 0) return;
    if (na <= nb) this.mergeLo(pa, na, pb, nb);
    else this.mergeHi(pa, na, pb, nb);
  }

  static powerloop(s1: number, n1: number, n2: number, n: number) {
    let result = 0;
    let a = 2 * s1 + n1;
    let b = a + n1 + n2;
    for (;;) {
      result++;
      if (a >= n) { a -= n; b -= n; } else if (b >= n) break;
      a <<= 1;
      b <<= 1;
    }
    return result;
  }

  foundNewRun(n2: number) {
    const p = this.pending;
    if (p.length) {
      const top = p[p.length - 1]!;
      const power = TimSort.powerloop(top.base, top.len, n2, this.keys.length);
      while (p.length > 1 && p[p.length - 2]!.power > power) this.mergeAt(p.length - 2);
      p[p.length - 1]!.power = power;
    }
  }

  sort() {
    let nremaining = this.keys.length;
    if (nremaining < 2) return;
    let r = 0, n0 = nremaining;
    while (n0 >= 64) { r |= n0 & 1; n0 >>= 1; }
    const minrun = n0 + r;
    let lo = 0;
    do {
      let n = this.countRun(lo, nremaining);
      if (n < minrun) {
        const force = nremaining <= minrun ? nremaining : minrun;
        this.binarySort(lo, force, n);
        n = force;
      }
      this.foundNewRun(n);
      this.pending.push({ base: lo, len: n, power: 0 });
      lo += n;
      nremaining -= n;
    } while (nremaining);
    const p = this.pending;
    while (p.length > 1) {
      let n = p.length - 2;
      if (n > 0 && p[n - 1]!.len < p[n + 1]!.len) n--;
      this.mergeAt(n);
    }
  }
}

/** sorted(items, key=key, reverse=reverse). */
export function sorted<T>(items: Iterable<T>, key: (item: T) => unknown = x => x, reverse = false): T[] {
  const vals = [...items];
  const keys = vals.map(key);
  if (reverse) { keys.reverse(); vals.reverse(); }
  new TimSort(keys, vals).sort();
  if (reverse) vals.reverse();
  return vals;
}

/** max(items, key=key, default=dflt). */
export function maxBy<T>(items: Iterable<T>, key: (item: T) => unknown, dflt: T | null = null): T | null {
  let best: T | null = null, bestKey: unknown, seen = false;
  for (const item of items) {
    const k = key(item);
    if (!seen || compare(k, ">", bestKey)) { best = item; bestKey = k; seen = true; }
  }
  return seen ? best : dflt;
}

// --- Dates: datetime.fromisoformat(...).timestamp(), CPython's C parser ---

const MINYEAR = 1, MAXYEAR = 9999;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_BEFORE_MONTH = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const daysInMonth = (y: number, m: number) => (m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m]!);
const ymdToOrd = (y: number, m: number, d: number) => {
  const p = y - 1;
  return p * 365 + Math.floor(p / 4) - Math.floor(p / 100) + Math.floor(p / 400) + DAYS_BEFORE_MONTH[m]! + (m > 2 && isLeap(y) ? 1 : 0) + d;
};
function ordToYmd(ordinal: number): [number, number, number] {
  let n = ordinal - 1;
  const n400 = Math.floor(n / 146097); n %= 146097;
  const n100 = Math.floor(n / 36524); n %= 36524;
  const n4 = Math.floor(n / 1461); n %= 1461;
  const n1 = Math.floor(n / 365); n %= 365;
  const year = n400 * 400 + 1 + n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = DAYS_BEFORE_MONTH[month]! + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= daysInMonth(year, month);
  }
  return [year, month, n - preceding + 1];
}

class IsoError extends Error {}
const bad = () => new IsoError();

function parseDigits(b: Uint8Array, p: number, count: number): [number, number] | null {
  let v = 0;
  for (let i = 0; i < count; i++) {
    const d = (b[p] ?? 0) - 48;
    if (d < 0 || d > 9) return null;
    v = v * 10 + d;
    p++;
  }
  return [v, p];
}

function parseDate(b: Uint8Array, len: number): [number, number, number] {
  let r = parseDigits(b, 0, 4);
  if (!r) throw bad();
  const year = r[0];
  let p = r[1];
  const sep = b[p] === 0x2d;
  if (sep) p++;
  if (b[p] === 0x57) {
    p++;
    r = parseDigits(b, p, 2);
    if (!r) throw bad();
    const week = r[0];
    p = r[1];
    let day = 1;
    if (p < len) {
      if (sep && b[p++] !== 0x2d) throw bad();
      r = parseDigits(b, p, 1);
      if (!r) throw bad();
      day = r[0];
    }
    if (year < MINYEAR || year > MAXYEAR) throw bad();
    if (week <= 0 || week >= 53) {
      const first = (ymdToOrd(year, 1, 1) + 6) % 7;
      if (!(week === 53 && (first === 3 || (first === 2 && isLeap(year))))) throw bad();
    }
    if (day <= 0 || day >= 8) throw bad();
    const jan1 = ymdToOrd(year, 1, 1);
    const firstWeekday = (jan1 + 6) % 7;
    let monday = jan1 - firstWeekday;
    if (firstWeekday > 3) monday += 7;
    return ordToYmd(monday + (week - 1) * 7 + day - 1);
  }
  r = parseDigits(b, p, 2);
  if (!r) throw bad();
  const month = r[0];
  p = r[1];
  if (sep && b[p++] !== 0x2d) throw bad();
  r = parseDigits(b, p, 2);
  if (!r) throw bad();
  return [year, month, r[0]];
}

/** Returns [h, m, s, us, rv] where rv is 0 (end) or 1 (more text), or throws. */
function parseHms(b: Uint8Array, start: number, end: number): [number, number, number, number, number] {
  const vals = [0, 0, 0];
  let p = start;
  let hasSep = true;
  let us = 0;
  for (let i = 0; i < 3; i++) {
    const r = parseDigits(b, p, 2);
    if (!r) throw bad();
    vals[i] = r[0];
    p = r[1];
    const c = b[p++] ?? 0;
    if (i === 0) hasSep = c === 0x3a;
    if (c === 0x2e || c === 0x2c) {
      if (i < 2) throw bad();
      if (p >= end) throw bad();
      break;
    } else if (p >= end) {
      return [vals[0]!, vals[1]!, vals[2]!, 0, c !== 0 ? 1 : 0];
    } else if (hasSep && c === 0x3a) {
      if (i === 2) throw bad();
      continue;
    } else if (!hasSep) {
      p--;
    } else {
      throw bad();
    }
  }
  const remains = end - p;
  const toParse = Math.min(remains, 6);
  const r = parseDigits(b, p, toParse);
  if (!r) throw bad();
  us = r[0];
  p = r[1];
  if (toParse < 6) us *= [100000, 10000, 1000, 100, 10][toParse - 1]!;
  while ((b[p] ?? 0) >= 48 && (b[p] ?? 0) <= 57) p++;
  return [vals[0]!, vals[1]!, vals[2]!, us, (b[p] ?? 0) !== 0 ? 1 : 0];
}

function separatorAt(b: Uint8Array, len: number): number {
  const isDigit = (c: number | undefined) => c !== undefined && c >= 48 && c <= 57;
  if (len === 7) return 7;
  if (b[4] === 0x2d) {
    if (b[5] === 0x57) {
      if (len < 8) return -1;
      if (len > 8 && b[8] === 0x2d) {
        if (len === 9) return -1;
        if (len > 10 && isDigit(b[10])) return 8;
        return 10;
      }
      return 8;
    }
    return 10;
  }
  if (b[4] === 0x57) {
    let idx = 7;
    for (; idx < len; idx++) if (!isDigit(b[idx])) break;
    if (idx < 9) return idx;
    return idx % 2 === 0 ? 7 : 8;
  }
  return 8;
}

/** Seconds since the epoch for local wall time, as CPython's local_to_seconds (fold=0). */
function localToSeconds(y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const EPOCH = 719163 * 86400;
  const utc = (Y: number, M: number, D: number, H: number, MI: number, S: number) => {
    if (Y < MINYEAR || Y > MAXYEAR) throw new PyError("ValueError", `year must be in ${MINYEAR}..${MAXYEAR}, not ${Y}`);
    return ((ymdToOrd(Y, M, D) * 24 + H) * 60 + MI) * 60 + S;
  };
  const local = (u: number) => {
    const t = new Date((u - EPOCH) * 1000);
    return utc(t.getFullYear(), t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes(), t.getSeconds());
  };
  const t = utc(y, mo, d, h, mi, s);
  const lt0 = local(t);
  const a = lt0 - t;
  const u1 = t - a;
  const t1 = local(u1);
  let b: number;
  if (t1 === t) {
    const u2 = u1 - 24 * 3600;
    b = local(u2) - u2;
    if (a === b) return u1;
  } else {
    b = t1 - u1;
  }
  const u2 = t - b;
  const t2 = local(u2);
  if (t2 === t) return u2;
  if (t1 === t) return u1;
  return Math.max(u1, u2);
}

/** Correctly rounded n / 10^6 (Python's timedelta.total_seconds()). */
function microsToSeconds(n: bigint): number {
  const neg = n < 0n;
  let a = neg ? -n : n;
  if (a < 2n ** 53n) return (neg ? -1 : 1) * (Number(a) / 1e6);
  const d = 1000000n;
  const shift = a.toString(2).length - d.toString(2).length - 55;
  let q: bigint, r: bigint;
  if (shift >= 0) { q = a / (d << BigInt(shift)); r = a % (d << BigInt(shift)); } else { q = (a << BigInt(-shift)) / d; r = (a << BigInt(-shift)) % d; }
  const sticky = r !== 0n ? 1n : 0n;
  // q has 55 or 56 bits; keep 53 with round-half-even using the dropped bits plus sticky.
  const extra = BigInt(q.toString(2).length - 53);
  const dropped = q & ((1n << extra) - 1n);
  q >>= extra;
  const half = 1n << (extra - 1n);
  if (dropped > half || (dropped === half && (sticky || (q & 1n)))) q += 1n;
  a = q;
  const out = Number(a) * 2 ** (shift + Number(extra));
  return neg ? -out : out;
}

/** datetime.fromisoformat(text).timestamp(), throwing IsoError where Python raises ValueError. */
function isoTimestamp(text: string): number {
  if ([...text].length < 7) throw bad();
  const encoded = new TextEncoder().encode(text);
  if (/[\ud800-\udfff]/.test(text.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""))) {
    // A lone surrogate is only allowed as the separator, where Python swaps it for 'T'.
    const cps = [...text];
    const at0 = [7, 8, 10].find(i => i <= cps.length && i < cps.length && /^[\ud800-\udfff]$/.test(cps[i]!));
    if (at0 === undefined) throw bad();
    cps[at0] = "T";
    if (cps.some(c => /^[\ud800-\udfff]$/.test(c))) throw bad();
    return isoTimestamp(cps.join(""));
  }
  const b = encoded;
  const len = b.length;
  const sepAt = separatorAt(b, len);
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, us = 0;
  let offset: number | null = null;
  let offsetUs = 0;
  [year, month, day] = parseDate(b, sepAt);
  if (len > sepAt) {
    let p = sepAt;
    const lead = b[p]!;
    p += (lead & 0x80) === 0 ? 1 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf0) === 0xf0 ? 4 : 2;
    const end = len;
    let tz = p;
    do {
      if (b[tz] === 0x5a || b[tz] === 0x2b || b[tz] === 0x2d) break;
    } while (++tz < end);
    const [h, mi, s, u, rv] = parseHms(b, p, tz);
    [hour, minute, second, us] = [h, mi, s, u];
    if (tz === end) {
      if (rv === 1) throw bad();
    } else if (b[tz] === 0x5a) {
      if ((b[tz + 1] ?? 0) !== 0) throw bad();
      offset = 0;
    } else {
      const sign = b[tz] === 0x2d ? -1 : 1;
      const [th, tm, ts, tus, trv] = parseHms(b, tz + 1, end);
      if (trv) throw bad();
      offset = sign * (th * 3600 + tm * 60 + ts);
      offsetUs = sign * tus;
    }
  }
  if (offset !== null && (offset !== 0 || offsetUs !== 0)) {
    const total = offset * 1e6 + offsetUs;
    if (total <= -86400e6 || total >= 86400e6) throw new PyError("ValueError", "offset out of range");
  }
  if (hour === 24 && month <= 12) {
    const dim = daysInMonth(year, month);
    if (day <= dim) {
      if (minute === 0 && second === 0 && us === 0) {
        hour = 0;
        day += 1;
        if (day > dim) {
          day = 1;
          month += 1;
          if (month > 12) { month = 1; year += 1; }
        }
      } else {
        throw new PyError("ValueError", "minute, second, and microsecond must be 0 when hour is 24");
      }
    }
  }
  if (year < MINYEAR || year > MAXYEAR) throw new PyError("ValueError", "year out of range");
  if (month < 1 || month > 12) throw new PyError("ValueError", "month out of range");
  if (day < 1 || day > daysInMonth(year, month)) throw new PyError("ValueError", "day out of range");
  if (hour > 23 || minute > 59 || second > 59) throw new PyError("ValueError", "time out of range");
  if (offset === null) {
    return localToSeconds(year, month, day, hour, minute, second) - 719163 * 86400 + us / 1e6;
  }
  const wall = BigInt(((ymdToOrd(year, month, day) - 719163) * 24 + hour) * 3600 + minute * 60 + second) * 1000000n + BigInt(us);
  return microsToSeconds(wall - BigInt(offset) * 1000000n - BigInt(offsetUs));
}

/** `datetime.fromisoformat(text)` succeeded/failed + `.timestamp()`; ValueError of any kind is reported as null. */
export function isoToTimestamp(text: string): number | null {
  try {
    return isoTimestamp(text);
  } catch (error) {
    if (error instanceof IsoError || (error instanceof PyError && error.type === "ValueError")) return null;
    throw error;
  }
}

// --- json.loads / json.dumps, as Python's json module (C scanner, same messages and positions) ---

class StopIteration_ {
  constructor(readonly at: number) {}
}

function decodeError(msg: string, doc: string[], pos: number): PyError {
  let lineno = 1, last = -1;
  for (let i = 0; i < pos && i < doc.length; i++) if (doc[i] === "\n") { lineno++; last = i; }
  return ERR("JSONDecodeError", `${msg}: line ${lineno} column ${pos - last} (char ${pos})`);
}

const JSON_WS = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r";

function intFromDigits(text: string): number | bigint {
  const digits = text.replace("-", "").length;
  if (digits > 4300) {
    throw ERR("ValueError", `Exceeds the limit (4300 digits) for integer string conversion: value has ${digits} digits; use sys.set_int_max_str_digits() to increase the limit`);
  }
  return normInt(BigInt(text));
}

class JsonScanner {
  constructor(readonly s: string[]) {}
  get len() {
    return this.s.length;
  }
  ws(i: number) {
    while (i < this.len && JSON_WS(this.s[i])) i++;
    return i;
  }
  fail(msg: string, pos: number): never {
    throw decodeError(msg, this.s, pos);
  }

  scanOnce(idx: number): [unknown, number] {
    const s = this.s, n = this.len;
    if (idx >= n) throw new StopIteration_(idx);
    const c = s[idx];
    const word = (w: string) => s.slice(idx, idx + w.length).join("") === w && idx + w.length - 1 < n;
    switch (c) {
      case '"': return this.scanString(idx + 1);
      case "{": return this.object(idx + 1);
      case "[": return this.array(idx + 1);
      case "n": if (word("null")) return [null, idx + 4]; break;
      case "t": if (word("true")) return [true, idx + 4]; break;
      case "f": if (word("false")) return [false, idx + 5]; break;
      case "N": if (word("NaN")) return [Number.NaN, idx + 3]; break;
      case "I": if (word("Infinity")) return [Infinity, idx + 8]; break;
      case "-": if (word("-Infinity")) return [-Infinity, idx + 9]; break;
    }
    return this.number(idx);
  }

  number(start: number): [unknown, number] {
    const s = this.s, end = this.len - 1;
    const digit = (i: number) => s[i] !== undefined && s[i]! >= "0" && s[i]! <= "9";
    let idx = start;
    if (s[idx] === "-") {
      idx++;
      if (idx > end) throw new StopIteration_(start);
    }
    if (s[idx]! >= "1" && s[idx]! <= "9") {
      idx++;
      while (idx <= end && digit(idx)) idx++;
    } else if (s[idx] === "0") {
      idx++;
    } else {
      throw new StopIteration_(start);
    }
    let isFloat = false;
    if (idx < end && s[idx] === "." && digit(idx + 1)) {
      isFloat = true;
      idx += 2;
      while (idx <= end && digit(idx)) idx++;
    }
    if (idx < end && (s[idx] === "e" || s[idx] === "E")) {
      const eStart = idx;
      idx++;
      if (idx < end && (s[idx] === "-" || s[idx] === "+")) idx++;
      while (idx <= end && digit(idx)) idx++;
      if (digit(idx - 1)) isFloat = true;
      else idx = eStart;
    }
    const text = s.slice(start, idx).join("");
    return [isFloat ? Number(text) : intFromDigits(text), idx];
  }

  scanString(end: number): [string, number] {
    const s = this.s, len = this.len;
    const begin = end - 1;
    let out = "";
    for (;;) {
      let next = end;
      let c = "";
      for (; next < len; next++) {
        c = s[next]!;
        if (c === '"' || c === "\\") break;
        if (c.codePointAt(0)! <= 0x1f) this.fail("Invalid control character at", next);
      }
      if (next >= len) c = next > end ? s[next - 1]! : "";
      if (c !== '"' && c !== "\\") this.fail("Unterminated string starting at", begin);
      if (c === '"' && next < len && s[next] === '"' && next >= end) {
        out += s.slice(end, next).join("");
        return [out, next + 1];
      }
      out += s.slice(end, next).join("");
      next++;
      if (next === len) this.fail("Unterminated string starting at", begin);
      const e = s[next]!;
      if (e !== "u") {
        end = next + 1;
        const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (!Object.hasOwn(simple, e)) this.fail("Invalid \\escape", end - 2);
        out += simple[e];
        continue;
      }
      next++;
      end = next + 4;
      if (end > len) this.fail("Invalid \\uXXXX escape", next - 1);
      const hex = (from: number, to: number) => {
        let v = 0;
        for (let i = from; i < to; i++) {
          const d = s[i]!;
          if (!/^[0-9a-fA-F]$/.test(d)) return -1;
          v = (v << 4) | parseInt(d, 16);
        }
        return v;
      };
      let code = hex(next, end);
      if (code < 0) this.fail("Invalid \\uXXXX escape", end - 5);
      if (code >= 0xd800 && code <= 0xdbff && end + 6 < len && s[end] === "\\" && s[end + 1] === "u") {
        const low = hex(end + 2, end + 6);
        if (low < 0) this.fail("Invalid \\uXXXX escape", end + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
          end += 6;
        }
      }
      out += String.fromCodePoint(code);
    }
  }

  object(idx: number): [Dict, number] {
    const s = this.s, end = this.len - 1;
    const out: Dict = {};
    idx = this.ws(idx);
    if (idx > end || s[idx] !== "}") {
      for (;;) {
        if (idx > end || s[idx] !== '"') this.fail("Expecting property name enclosed in double quotes", idx);
        const [key, afterKey] = this.scanString(idx + 1);
        idx = this.ws(afterKey);
        if (idx > end || s[idx] !== ":") this.fail("Expecting ':' delimiter", idx);
        idx = this.ws(idx + 1);
        const [val, afterVal] = this.scanOnce(idx);
        put(out, key, val);
        idx = this.ws(afterVal);
        if (idx <= end && s[idx] === "}") break;
        if (idx > end || s[idx] !== ",") this.fail("Expecting ',' delimiter", idx);
        const comma = idx;
        idx = this.ws(idx + 1);
        if (idx <= end && s[idx] === "}") this.fail("Illegal trailing comma before end of object", comma);
      }
    }
    return [out, idx + 1];
  }

  array(idx: number): [unknown[], number] {
    const s = this.s, end = this.len - 1;
    const out: unknown[] = [];
    idx = this.ws(idx);
    if (idx > end || s[idx] !== "]") {
      for (;;) {
        const [val, after] = this.scanOnce(idx);
        out.push(val);
        idx = this.ws(after);
        if (idx <= end && s[idx] === "]") break;
        if (idx > end || s[idx] !== ",") this.fail("Expecting ',' delimiter", idx);
        const comma = idx;
        idx = this.ws(idx + 1);
        if (idx <= end && s[idx] === "]") this.fail("Illegal trailing comma before end of array", comma);
      }
    }
    return [out, idx + 1];
  }
}

/** Python's json.loads on a str. */
export function jsonLoads(text: string): unknown {
  const s = [...text];
  const scanner = new JsonScanner(s);
  if (s[0] === "\ufeff") scanner.fail("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0);
  const start = scanner.ws(0);
  let value: unknown, end: number;
  try {
    [value, end] = scanner.scanOnce(start);
  } catch (error) {
    if (error instanceof StopIteration_) scanner.fail("Expecting value", error.at);
    throw error;
  }
  end = scanner.ws(end);
  if (end !== s.length) scanner.fail("Extra data", end);
  return value;
}

/** Python's json.loads on bytes: detect the encoding the way json.detect_encoding does, then parse. */
export function jsonLoadsBytes(b: Uint8Array): unknown {
  const starts = (...xs: number[]) => xs.every((x, i) => b[i] === x);
  let enc = "utf-8";
  if (starts(0x00, 0x00, 0xfe, 0xff) || starts(0xff, 0xfe, 0x00, 0x00)) enc = "utf-32";
  else if (starts(0xfe, 0xff) || starts(0xff, 0xfe)) enc = "utf-16";
  else if (starts(0xef, 0xbb, 0xbf)) enc = "utf-8-sig";
  else if (b.length >= 4) {
    if (!b[0]) enc = b[1] ? "utf-16-be" : "utf-32-be";
    else if (!b[1]) enc = b[2] || b[3] ? "utf-16-le" : "utf-32-le";
  } else if (b.length === 2) {
    if (!b[0]) enc = "utf-16-be";
    else if (!b[1]) enc = "utf-16-le";
  }
  let text: string;
  try {
    if (enc.startsWith("utf-32")) {
      const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
      let little = enc === "utf-32-le", i = 0;
      if (enc === "utf-32") { little = b[0] === 0xff; i = 4; }
      if ((b.length - i) % 4) throw new Error("truncated data");
      text = "";
      for (; i < b.length; i += 4) text += String.fromCodePoint(view.getUint32(i, little));
    } else if (enc === "utf-8-sig") {
      text = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(3));
    } else {
      text = new TextDecoder(enc, { fatal: true }).decode(b);
    }
  } catch (error) {
    throw ERR("UnicodeDecodeError", `'${enc}' codec can't decode bytes: ${error instanceof Error ? error.message : String(error)}`);
  }
  return jsonLoads(text);
}

/** json.loads(x) for a str or bytes value. */
export function loads(v: unknown): unknown {
  if (isStr(v)) return jsonLoads(v);
  if (isBytes(v)) return jsonLoadsBytes(v);
  throw ERR("TypeError", `the JSON object must be str, bytes or bytearray, not ${typeName(v)}`);
}

/** json.dumps(value) with Python's defaults (ensure_ascii, allow_nan); compact=True is separators=(",", ":"). */
export function jsonDumps(v: unknown, compact = true): string {
  const [item, kv] = compact ? [",", ":"] : [", ", ": "];
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "NaN";
    if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
    return numberStr(v);
  }
  if (isStr(v)) {
    let out = '"';
    for (let i = 0; i < v.length; i++) {
      const c = v.charCodeAt(i);
      const ch = v[i]!;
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
  }
  if (Array.isArray(v)) return `[${v.map(x => jsonDumps(x, compact)).join(item)}]`;
  if (isBytes(v)) throw ERR("TypeError", "Object of type bytes is not JSON serializable");
  return `{${Object.entries(v as Dict).map(([k, x]) => `${jsonDumps(k)}${kv}${jsonDumps(x, compact)}`).join(item)}}`;
}

// --- More str methods ---

const LINE_BREAKS = new Set(["\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"]);
/** str.splitlines(). */
export function splitlines(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (LINE_BREAKS.has(ch)) {
      out.push(cur);
      cur = "";
      if (ch === "\r" && text[i + 1] === "\n") i++;
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** str.split() with no separator. */
export function splitWs(text: string): string[] {
  return [...text].reduce<string[]>((acc, ch, i, all) => {
    if (isSpace(ch)) return acc;
    if (i === 0 || isSpace(all[i - 1]!)) acc.push(ch);
    else acc[acc.length - 1] += ch;
    return acc;
  }, []);
}

/** str.isdigit(). */
export function isdigit(text: string): boolean {
  const cps = [...text];
  return cps.length > 0 && cps.every(ch => DIGIT_RE.test(ch) || OTHER_DIGITS.some(([a, b]) => ch.codePointAt(0)! >= a && ch.codePointAt(0)! <= b));
}

/** An own-property write that is safe for any key, `__proto__` included. */
export function put(d: Dict, key: string, value: unknown) {
  Object.defineProperty(d, key, { value, enumerable: true, writable: true, configurable: true });
}
