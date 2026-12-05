/** The few Python behaviors the overview needs beyond transcript/py.ts: dict and set membership by
 * hash equality, numbers that may be ints, floats or bools, `json.loads` of a DB value, and
 * `json.dumps(value, default=str)` of a DB value. */
import { PyCrash, PyFloat, PyLibraryValueError, isMapping, pyJsonDumps, pyJsonLoads, pyNumber, pyRepr } from "../transcript/py.ts";

/** The key a value hashes to in a Python dict or set: 1, 1.0 and True are one key; lists and dicts can't be keys. */
export function hkey(value: unknown): string {
  if (value === null || value === undefined) return "N";
  if (typeof value === "boolean") return `n:${value ? 1 : 0}`;
  if (typeof value === "number") return `n:${value === 0 ? 0 : value}`;
  if (value instanceof PyFloat) return `n:${value.value === 0 ? 0 : value.value}`;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? `n:${Number(value)}` : `n:${value}`;
  if (typeof value === "string") return `s:${value}`;
  if (value instanceof Uint8Array) return `b:${Buffer.from(value).toString("hex")}`;
  throw new PyCrash("unhashable type");
}

/** A Python dict keyed by hash equality, keeping insertion order. */
export class PyMap<V> {
  private map = new Map<string, [unknown, V]>();
  has = (key: unknown) => this.map.has(hkey(key));
  get = (key: unknown) => this.map.get(hkey(key))?.[1];
  set(key: unknown, value: V) {
    const k = hkey(key), old = this.map.get(k);
    this.map.set(k, [old ? old[0] : key, value]);
  }
  delete = (key: unknown) => this.map.delete(hkey(key));
  clear = () => this.map.clear();
  get size() {
    return this.map.size;
  }
  keys = () => [...this.map.values()].map(([k]) => k);
  values = () => [...this.map.values()].map(([, v]) => v);
}

/** A number in arithmetic: an int, a float or a bool; anything else is a TypeError. */
export function num(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  throw new PyCrash("unsupported operand type");
}

/** `value.get(key)` on a dict from decoded JSON or a row built here. */
export function dget(value: unknown, key: string): unknown {
  if (value instanceof Map) return value.has(key) ? value.get(key) : null;
  if (isMapping(value)) return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : null;
  throw new PyCrash("object has no attribute 'get'");
}
export const isDictValue = (value: unknown) => isMapping(value);

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
/** json.loads(value) for a value read from SQLite: str or bytes, else a TypeError. */
export function jsonLoads(value: unknown): unknown {
  if (typeof value === "string") return pyJsonLoads(value);
  if (value instanceof Uint8Array) {
    let text: string;
    try {
      text = strictUtf8.decode(value);
    } catch {
      throw new PyLibraryValueError("can't decode");
    }
    return pyJsonLoads(text);
  }
  throw new PyCrash("the JSON object must be str, bytes or bytearray");
}

/** repr(bytes) */
export function bytesRepr(data: Uint8Array): string {
  const has = (c: number) => data.includes(c);
  const quote = has(0x27) && !has(0x22) ? '"' : "'";
  let out = `b${quote}`;
  for (const c of data) {
    if (c === quote.charCodeAt(0) || c === 0x5c) out += `\\${String.fromCharCode(c)}`;
    else if (c === 0x09) out += "\\t";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c < 0x20 || c >= 0x7f) out += `\\x${c.toString(16).padStart(2, "0")}`;
    else out += String.fromCharCode(c);
  }
  return out + quote;
}

/** json.dumps(value, default=str) for a DB value (int, float, bytes, None). */
export function jsonDumpsDefaultStr(value: unknown): string {
  if (value instanceof Uint8Array) return pyJsonDumps(bytesRepr(value));
  if (typeof value === "bigint") return value.toString();
  return pyJsonDumps(value);
}

export { pyNumber, pyRepr };
