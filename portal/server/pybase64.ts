/** `base64.b64decode` and `base64.urlsafe_b64decode` as Python 3.14 runs them (not validating),
 * error messages and classes included.
 *
 * Characters outside the alphabet are skipped, and an `=` doesn't end the input: decoding carries on
 * after it, and only the `=` after the last data character counts when the input stops mid-quad. */
import { PyValueError } from "./pyjson.ts";
import { pyTypeName } from "./store/python.ts";

/** Python's TypeError: a value that isn't text. */
export class PyTypeError extends Error {
  override name = "TypeError";
}
/** Python's ValueError, named as Python names it (push logs the class name). */
export class ValueErrorNamed extends PyValueError {
  override name = "ValueError";
}
/** `binascii.Error`, a ValueError subclass, for a bad length or padding. */
export class BinasciiError extends PyValueError {
  override name = "Error";
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `base64.b64decode(text)` for a str. */
export function b64decode(text: unknown): Uint8Array {
  if (typeof text !== "string") throw new PyTypeError(`argument should be a bytes-like object or ASCII string, not '${pyTypeName(text)}'`);
  for (const ch of text) if (ch.codePointAt(0)! > 0x7f) throw new ValueErrorNamed("string argument should contain only ASCII characters");
  const out: number[] = [];
  let quad = 0, left = 0, pads = 0, data = 0;
  for (const ch of text) {
    if (ch === "=") {
      pads++;
      continue;
    }
    const value = ALPHABET.indexOf(ch);
    if (value < 0) continue;
    pads = 0;
    data++;
    if (quad === 0) left = value;
    else if (quad === 1) { out.push(((left << 2) | (value >> 4)) & 0xff); left = value & 0x0f; }
    else if (quad === 2) { out.push(((left << 4) | (value >> 2)) & 0xff); left = value & 0x03; }
    else out.push(((left << 6) | value) & 0xff);
    quad = (quad + 1) % 4;
  }
  if (quad === 1) throw new BinasciiError(`Invalid base64-encoded string: number of data characters (${data}) cannot be 1 more than a multiple of 4`);
  if (quad > 1 && quad + pads < 4) throw new BinasciiError("Incorrect padding");
  return Uint8Array.from(out);
}

/** `base64.urlsafe_b64decode(text)`: `-` and `_` read as `+` and `/`, which stay valid too. */
export function urlsafeB64decode(text: unknown): Uint8Array {
  if (typeof text !== "string") return b64decode(text);
  for (const ch of text) if (ch.codePointAt(0)! > 0x7f) throw new ValueErrorNamed("string argument should contain only ASCII characters");
  return b64decode(text.replaceAll("-", "+").replaceAll("_", "/"));
}
