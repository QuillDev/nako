// The few Python behaviors the machine modules need that the shared helpers don't have yet:
// int() on text, int / int true division, round() of a float, and OSError messages for file reads.
import { DIGITS } from "../transcript/unicode-tables.ts";
import { pyLower, pyRepr, pyStrip, pyUpper } from "../transcript/py.ts";
import { TITLE_EXCEPTIONS } from "./unicode.ts";
import { PyError } from "../prs/py.ts";

export { PyError };

const digit = new Map<number, number>(DIGITS);
const MAX_STR_DIGITS = 4300;

/** int(text) for a str, with CPython's messages (the literal's repr is cut at 200 characters). */
export function pyInt(text: string): bigint {
  const bad = () => new PyError("ValueError", `invalid literal for int() with base 10: ${Array.from(pyRepr(text)).slice(0, 200).join("")}`);
  const points = Array.from(pyStrip(text));
  let i = 0, negative = false;
  if (points[0] === "+" || points[0] === "-") negative = points[i++] === "-";
  let digits = "", underscore = false;
  for (; i < points.length; i++) {
    const ch = points[i]!;
    if (ch === "_" && digits && !underscore) {
      underscore = true;
      continue;
    }
    const d = digit.get(ch.codePointAt(0)!);
    if (d === undefined) throw bad();
    digits += d;
    underscore = false;
  }
  if (!digits || underscore) throw bad();
  if (digits.length > MAX_STR_DIGITS) {
    throw new PyError("ValueError", `Exceeds the limit (${MAX_STR_DIGITS} digits) for integer string conversion: value has ${digits.length} digits; use sys.set_int_max_str_digits() to increase the limit`);
  }
  const value = BigInt(digits);
  return negative ? -value : value;
}

const bitLength = (n: bigint) => (n === 0n ? 0 : n.toString(2).length);

/** a / b for Python ints: the correctly rounded float, OverflowError past the float range. */
export function trueDiv(a: bigint, b: bigint): number {
  if (b === 0n) throw new PyError("ZeroDivisionError", "division by zero");
  const negative = (a < 0n) !== (b < 0n);
  if (a < 0n) a = -a;
  if (b < 0n) b = -b;
  if (a === 0n) return negative ? -0 : 0;
  const LIMIT = 2n ** 53n;
  if (a <= LIMIT && b <= LIMIT) return (negative ? -1 : 1) * (Number(a) / Number(b));
  // A quotient with at least 55 bits, the remainder kept as a sticky bit, then rounded half to even
  // to 53 bits (fewer where the result is subnormal).
  const shift = 55 - (bitLength(a) - bitLength(b));
  const num = shift >= 0 ? a << BigInt(shift) : a;
  const den = shift >= 0 ? b : b << BigInt(-shift);
  let q = num / den;
  const sticky = num % den !== 0n;
  const exponent = bitLength(q) - 1 - shift;
  const precision = exponent < -1022 ? exponent + 1075 : 53;
  const extra = bitLength(q) - precision;
  let lsb = -shift;
  if (extra > 0) {
    const half = 1n << BigInt(extra - 1), low = q & ((1n << BigInt(extra)) - 1n);
    q >>= BigInt(extra);
    if (low > half || (low === half && (sticky || (q & 1n) === 1n))) q += 1n;
    lsb += extra;
  }
  // Two steps, so neither factor overflows on its own when the product is still in range.
  const value = Number(q) * 2 ** Math.trunc(lsb / 2) * 2 ** (lsb - Math.trunc(lsb / 2));
  if (!Number.isFinite(value)) throw new PyError("OverflowError", "integer division result too large for a float");
  return negative ? -value : value;
}

/** round(x) for a float: the nearest int, halves to even. */
export function pyRound(x: number): bigint {
  if (Number.isNaN(x)) throw new PyError("ValueError", "cannot convert float NaN to integer");
  if (!Number.isFinite(x)) throw new PyError("OverflowError", "cannot convert float infinity to integer");
  const floor = Math.floor(x), diff = x - floor;
  const whole = diff > 0.5 || (diff === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
  return BigInt(whole);
}

const OS_ERRORS: Record<string, [number, string, string]> = {
  ENOENT: [2, "FileNotFoundError", "No such file or directory"],
  EACCES: [13, "PermissionError", "Permission denied"],
  EISDIR: [21, "IsADirectoryError", "Is a directory"],
  ENOTDIR: [20, "NotADirectoryError", "Not a directory"],
  ELOOP: [40, "OSError", "Too many levels of symbolic links"],
  EEXIST: [17, "FileExistsError", "File exists"],
};

/** The OSError Python raises opening `path`, from a Node fs error. Unknown codes are rethrown. */
export function pyOSError(error: unknown, path: string): PyError {
  const known = OS_ERRORS[(error as { code?: string }).code ?? ""];
  if (!known) throw error;
  const [errno, type, text] = known;
  return new PyError(type, `[Errno ${errno}] ${text}: ${pyRepr(path)}`);
}

/** str(Path(text)) on POSIX: repeated and trailing slashes and "." parts dropped, ".." kept. */
export function pyPath(text: string): string {
  if (text === "") return ".";
  const root = text.startsWith("//") && !text.startsWith("///") ? "//" : text.startsWith("/") ? "/" : "";
  const parts = text.split("/").filter(part => part && part !== ".");
  return root + parts.join("/") || ".";
}

export const joinPath = (dir: string, name: string) => (dir === "." ? name : dir.endsWith("/") ? dir + name : `${dir}/${name}`);

const titleMap = new Map<number, string>(TITLE_EXCEPTIONS);

/** str.capitalize(): the first character in title case, the rest lower. */
export function capitalize(text: string): string {
  const points = Array.from(text);
  if (!points.length) return "";
  const first = points[0]!, code = first.codePointAt(0)!;
  return (titleMap.get(code) ?? pyUpper(first)) + pyLower(points.slice(1).join(""));
}

/** Path(path).with_suffix(suffix) for a non-empty suffix starting with ".". */
export function withSuffix(path: string, suffix: string): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1), name = path.slice(slash + 1);
  const i = name.lastIndexOf(".");
  const stem = i !== -1 && name.slice(0, i).replace(/^\.+/, "") ? name.slice(0, i) : name;
  if (!stem || path === "." || path === "/") throw new PyError("ValueError", `PosixPath(${pyRepr(path)}) has an empty name`);
  return dir + stem + suffix;
}
