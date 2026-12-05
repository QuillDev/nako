// The few Python behaviors the store's messages and stored JSON depend on: str(), repr(), json.dumps,
// whitespace, splitlines, truthiness, ==, and the errors Python raises on wrong types.
import { NON_PRINTABLE } from "./unicode.ts";

export type PyErrorType =
  | "ValueError" | "UnicodeEncodeError" | "TypeError" | "KeyError" | "AttributeError" | "IntegrityError" | "OperationalError";

/** An error Python's Store raises, with its class name. ValueError and UnicodeEncodeError are the 400s. */
export class StoreError extends Error {
  constructor(readonly type: PyErrorType, message: string) {
    super(message);
    this.name = type;
  }
  get badRequest(): boolean {
    return this.type === "ValueError" || this.type === "UnicodeEncodeError";
  }
}

export const valueError = (message: string) => new StoreError("ValueError", message);

/** A Python float whose value is a whole number (1.0), so it stays a float through a round trip. */
export class PyFloat {
  constructor(readonly value: number) {}
}

/**
 * A value as Python's json module sees it. Dicts are Maps because a JS object reorders
 * integer-like keys; whole-number floats are PyFloat; ints past 2**53 are bigint.
 */
export type PyValue = null | boolean | number | bigint | string | PyFloat | PyValue[] | Map<string, PyValue>;

const toNumber = (v: unknown): number => (v instanceof PyFloat ? v.value : Number(v));

const ranges = NON_PRINTABLE.split(" ").map(part => {
  const [start, end = start] = part.split("-").map(hex => parseInt(hex, 16));
  return [start, end] as const;
});

function printable(code: number): boolean {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, [start, end] = ranges[mid];
    if (code < start) hi = mid - 1;
    else if (code > end) lo = mid + 1;
    else return false;
  }
  return true;
}

// str.isspace() and the line boundaries str.splitlines() uses (Python 3.14).
const SPACE = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
const LINE_BREAKS = "\n\v\f\r\x1c\x1d\x1e\x85\u2028\u2029";
const SPACES = new RegExp(`[${SPACE}]+`, "u");
const EDGES = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "gu");

export const chars = (s: string) => Array.from(s);
export const pyLen = (s: string) => chars(s).length;
export const pySlice = (s: string, end: number) => chars(s).slice(0, end).join("");
export const pyStrip = (s: string) => s.replace(EDGES, "");
/** str.split() with no arguments. */
export const pySplit = (s: string) => pyStrip(s).split(SPACES).filter(Boolean);
/** " ".join(s.split()) */
export const squash = (s: string) => pySplit(s).join(" ");

export function pySplitlines(s: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (!LINE_BREAKS.includes(s[i])) continue;
    lines.push(s.slice(start, i));
    if (s[i] === "\r" && s[i + 1] === "\n") i++;
    start = i + 1;
  }
  if (start < s.length) lines.push(s.slice(start));
  return lines;
}

const hex = (code: number, width: number) => code.toString(16).padStart(width, "0");

/** repr() of a str. */
export function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (printable(code)) out += ch;
    else if (code < 0x100) out += "\\x" + hex(code, 2);
    else if (code < 0x10000) out += "\\u" + hex(code, 4);
    else out += "\\U" + hex(code, 8);
  }
  return out + quote;
}

/** repr() of a float. Integral numbers are Python ints here, since JSON can't tell 1 from 1.0. */
export function pyFloat(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const [mantissa, expText] = Math.abs(x).toExponential().split("e");
  const digits = mantissa.replace(".", ""), exp = Number(expText), sign = x < 0 || Object.is(x, -0) ? "-" : "";
  if (exp < -4 || exp >= 16) {
    const body = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${body}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  const whole = digits.slice(0, exp + 1).padEnd(exp + 1, "0"), frac = digits.slice(exp + 1) || "0";
  return `${sign}${whole}.${frac}`;
}

const pyNumber = (n: number | bigint | PyFloat): string => {
  if (n instanceof PyFloat) return pyFloat(n.value);
  if (typeof n === "bigint") return n.toString();
  return Number.isInteger(n) ? BigInt(n).toString() : pyFloat(n);
};

const entries = (v: object): Array<[string, unknown]> => (v instanceof Map ? [...v.entries()] : Object.entries(v));

export function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "bigint") return "int";
  if (v instanceof PyFloat) return "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  return "dict";
}

const reprValue = (v: unknown): string => (typeof v === "string" ? pyRepr(v) : pyStr(v));

/** str() of a value parsed from JSON. */
export function pyStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number" || typeof v === "bigint" || v instanceof PyFloat) return pyNumber(v);
  if (Array.isArray(v)) return `[${v.map(reprValue).join(", ")}]`;
  return `{${entries(v as object).map(([k, item]) => `${pyRepr(k)}: ${reprValue(item)}`).join(", ")}}`;
}

export function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number" || typeof v === "bigint" || v instanceof PyFloat) return toNumber(v) !== 0;
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return entries(v as object).length > 0;
}

export function pyEq(a: unknown, b: unknown): boolean {
  const numeric = (v: unknown) => typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" || v instanceof PyFloat;
  if (numeric(a) && numeric(b)) {
    if (typeof a !== "bigint" && typeof b !== "bigint") return toNumber(a) === toNumber(b);
    const whole = (v: unknown) => (typeof v === "bigint" ? v : Number.isInteger(toNumber(v)) ? BigInt(toNumber(v)) : null);
    return whole(a) !== null && whole(a) === whole(b);
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => pyEq(item, b[i]));
  const left = new Map(entries(a)), right = new Map(entries(b));
  return left.size === right.size && [...left].every(([k, item]) => right.has(k) && pyEq(item, right.get(k)));
}

export type Dict = Record<string, unknown> | Map<string, unknown>;
export const isDict = (v: unknown): v is Dict =>
  v instanceof Map || (typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof PyFloat) && !(v instanceof Uint8Array));
const has = (d: Dict, key: string) => (d instanceof Map ? d.has(key) : Object.hasOwn(d, key));
const at = (d: Dict, key: string) => (d instanceof Map ? d.get(key) : d[key]);
/** dict.get(key, fallback) */
export const pyGet = (d: Dict, key: string, fallback: unknown = null) => (has(d, key) ? at(d, key) : fallback);

/** `key in value`, for the types JSON can hold. */
export function pyContains(value: unknown, key: string): boolean {
  if (typeof value === "string") return value.includes(key);
  if (Array.isArray(value)) return value.some(item => pyEq(item, key));
  if (isDict(value)) return has(value, key);
  throw new StoreError("TypeError", `argument of type '${pyTypeName(value)}' is not a container or iterable`);
}

/** `for item in value` */
export function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isDict(value)) return entries(value).map(([k]) => k);
  if (typeof value === "string") return chars(value);
  throw new StoreError("TypeError", `'${pyTypeName(value)}' object is not iterable`);
}

/** len(value) for a value pyIter accepted. */
export const pyCount = (value: unknown) => pyIter(value).length;

/** value["key"] */
export function pyItem(value: unknown, key: string): unknown {
  if (isDict(value)) {
    if (!has(value, key)) throw new StoreError("KeyError", pyRepr(key));
    return at(value, key);
  }
  if (typeof value === "string") throw new StoreError("TypeError", "string indices must be integers, not 'str'");
  if (Array.isArray(value)) throw new StoreError("TypeError", "list indices must be integers or slices, not str");
  throw new StoreError("TypeError", `'${pyTypeName(value)}' object is not subscriptable`);
}

/** value.append(item) */
export function pyAppend(value: unknown, item: unknown): void {
  if (!Array.isArray(value)) throw new StoreError("AttributeError", `'${pyTypeName(value)}' object has no attribute 'append'`);
  value.push(item);
}

function jsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], code = s.charCodeAt(i);
    if (ch === '"' || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20 || code > 0x7e) out += "\\u" + hex(code, 4);
    else out += ch;
  }
  return out + '"';
}

/** json.dumps(value) with its defaults: ", " and ": " separators, ASCII only, NaN allowed. */
export function pyJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" || typeof v === "bigint" || v instanceof PyFloat) {
    const n = toNumber(v);
    if (Number.isNaN(n)) return "NaN";
    if (!Number.isFinite(n)) return n > 0 ? "Infinity" : "-Infinity";
    return pyNumber(v);
  }
  if (typeof v === "string") return jsonString(v);
  if (Array.isArray(v)) return `[${v.map(pyJson).join(", ")}]`;
  return `{${entries(v as object).map(([k, item]) => `${jsonString(k)}: ${pyJson(item)}`).join(", ")}}`;
}

/** The error Python raises encoding a str with a lone surrogate to UTF-8 (sqlite binding, str.encode). */
export function checkUtf8(s: string): void {
  const points = chars(s);
  const lone = (p: string) => p.length === 1 && p.charCodeAt(0) >= 0xd800 && p.charCodeAt(0) <= 0xdfff;
  const start = points.findIndex(lone);
  if (start < 0) return;
  let end = start;
  while (end + 1 < points.length && lone(points[end + 1])) end++;
  const what = start === end
    ? `character '\\u${hex(points[start].charCodeAt(0), 4)}' in position ${start}`
    : `characters in position ${start}-${end}`;
  throw new StoreError("UnicodeEncodeError", `'utf-8' codec can't encode ${what}: surrogates not allowed`);
}

const NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?/y;
const CONSTANTS: Array<[string, PyValue]> = [["null", null], ["true", true], ["false", false], ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity]];

/** json.loads(text), keeping what JSON.parse loses: float vs int, big ints, and dict key order. */
export function pyParse(text: string): PyValue {
  let i = 0;
  const fail = (): never => {
    throw new StoreError("ValueError", `Bad JSON at char ${i}`);
  };
  const space = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i++;
  };
  const string = (): string => {
    const end = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    end.lastIndex = i;
    const match = end.exec(text) ?? fail();
    i = end.lastIndex;
    return match[0].slice(1, -1).replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_, code: string | undefined, ch: string) =>
      code ? String.fromCharCode(parseInt(code, 16)) : ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" } as Record<string, string>)[ch] ?? ch);
  };
  const value = (): PyValue => {
    space();
    const ch = text[i];
    if (ch === '"') return string();
    if (ch === "[") {
      i++;
      const list: PyValue[] = [];
      space();
      if (text[i] === "]") return i++, list;
      for (;;) {
        list.push(value());
        space();
        if (text[i] === "]") return i++, list;
        if (text[i++] !== ",") fail();
      }
    }
    if (ch === "{") {
      i++;
      const dict = new Map<string, PyValue>();
      space();
      if (text[i] === "}") return i++, dict;
      for (;;) {
        space();
        if (text[i] !== '"') fail();
        const key = string();
        space();
        if (text[i++] !== ":") fail();
        dict.set(key, value());
        space();
        if (text[i] === "}") return i++, dict;
        if (text[i++] !== ",") fail();
      }
    }
    for (const [word, constant] of CONSTANTS) if (text.startsWith(word, i)) return (i += word.length), constant;
    NUMBER.lastIndex = i;
    const match = NUMBER.exec(text) ?? fail();
    i = NUMBER.lastIndex;
    if (match[1] === undefined && match[2] === undefined) {
      const big = BigInt(match[0]);
      return Number.isSafeInteger(Number(big)) ? Number(big) : big;
    }
    const n = Number(match[0]);
    return Number.isInteger(n) ? new PyFloat(n) : n;
  };
  const out = value();
  space();
  if (i !== text.length) fail();
  return out;
}
