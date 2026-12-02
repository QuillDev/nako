/** Passkey sign-in checks as the Python portal's webauthn.py makes them, with its error messages. */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { CborError, CborMap, decode, loads as loadsCbor } from "./cbor.ts";
import { isDict, loadsBytes, PyValueError, type PyDict, type PyValue } from "./pyjson.ts";
import { pyStr, pyTruthy } from "./store/python.ts";

const ES256 = -7;
const RS256 = -257;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

/** webauthn.WebAuthnError, a ValueError: the portal answers 400 with its message. */
const fail = (message: string): never => {
  throw new PyValueError(message);
};

/** The origin Android's Credential Manager signs for an app, from its signing cert's SHA-256 (AA:BB:...). */
export function androidOrigin(cert: string) {
  const hex = cert.replaceAll(":", "").replace(/\s+/g, "");
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error("Invalid Android signing certificate fingerprint");
  return `android:apk-key-hash:${b64url(Buffer.from(hex, "hex"))}`;
}

export const b64url = (data: Uint8Array) => Buffer.from(data).toString("base64url");

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))`: stray characters skipped, then a padding check. */
export function unb64url(text: unknown): Uint8Array {
  // oxlint-disable-next-line no-control-regex
  if (typeof text !== "string" || !/^[\x00-\x7f]*$/.test(text)) return fail("malformed base64url");
  const padded = (text + "=".repeat((4 - (text.length % 4)) % 4)).replaceAll("-", "+").replaceAll("_", "/");
  const out: number[] = [];
  let quad = 0, left = 0, pads = 0;
  for (const char of padded) {
    if (char === "=") {
      if (quad >= 2 && quad + ++pads >= 4) return Uint8Array.from(out);
      continue;
    }
    const value = ALPHABET.indexOf(char);
    if (value < 0) continue;
    pads = 0;
    if (quad === 0) left = value;
    else if (quad === 1) { out.push(((left << 2) | (value >> 4)) & 0xff); left = value & 0x0f; }
    else if (quad === 2) { out.push(((left << 4) | (value >> 2)) & 0xff); left = value & 0x03; }
    else out.push(((left << 6) | value) & 0xff);
    quad = (quad + 1) % 4;
  }
  if (quad !== 0) fail("malformed base64url");
  return Uint8Array.from(out);
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** `json.loads(bytes)` for client data; anything it can't read is "not JSON". */
function clientData(raw: Uint8Array) {
  try {
    return loadsBytes(raw);
  } catch (error) {
    if (error instanceof PyValueError) return fail("client data is not JSON");
    throw error;
  }
}

/** `d.get(key, fallback)`: a key that's present keeps its value, even null. */
export const get = (d: PyDict, key: string, fallback: PyValue = null): PyValue => (key in d ? d[key]! : fallback);

function checkClientData(raw: Uint8Array, ceremony: string, challenge: Uint8Array, origins: Set<string>) {
  const client = clientData(raw);
  // Python calls client.get(...): JSON that isn't an object is an AttributeError, a 500.
  if (!isDict(client)) throw new Error("client data is not an object");
  if (get(client, "type") !== ceremony) fail("wrong ceremony type");
  if (!equal(unb64url(pyStr(get(client, "challenge", ""))), challenge)) fail("challenge mismatch");
  const origin = get(client, "origin");
  // `origin in set`: a list or dict is unhashable, a TypeError, a 500.
  if (Array.isArray(origin) || isDict(origin)) throw new Error("unhashable origin");
  if (typeof origin !== "string" || !origins.has(origin)) fail("origin mismatch");
  if (pyTruthy(get(client, "crossOrigin"))) fail("cross-origin ceremony");
}

function parseAuthData(raw: Uint8Array) {
  if (raw.length < 37) fail("authenticator data too short");
  const flags = raw[32]!;
  const signCount = new DataView(raw.buffer, raw.byteOffset + 33, 4).getUint32(0);
  if (flags & FLAG_AT) {
    if (raw.length < 55) fail("attested credential data too short");
    const length = (raw[53]! << 8) | raw[54]!;
    if (raw.length < 55 + length) fail("credential id truncated");
    let key;
    try {
      [key] = decode(raw, 55 + length);
    } catch (error) {
      if (error instanceof CborError) fail("malformed credential public key");
      throw error;
    }
    if (!(key instanceof CborMap)) fail("credential public key is not a COSE map");
  }
  return { rpIdHash: raw.slice(0, 32), flags, signCount };
}

/** Python's `==` between a decoded COSE value and an int: True is 1, 1.0 is 1. */
const is = (value: unknown, want: number) =>
  (typeof value === "boolean" ? Number(value) : typeof value === "number" || typeof value === "bigint" ? Number(value) : NaN) === want;
const big = (bytes: Uint8Array) => (bytes.length ? BigInt(`0x${Buffer.from(bytes).toString("hex")}`) : 0n);
const P256 = { p: 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n, b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn };

function publicKey(cose: CborMap): KeyObject {
  const bytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;
  if (is(cose.get(3), ES256) && is(cose.get(1), 2) && is(cose.get(-1), 1)) {
    const x = cose.get(-2), y = cose.get(-3);
    if (!(bytes(x) && bytes(y) && x.length === 32 && y.length === 32)) return fail("bad EC2 key");
    // cryptography's check, a plain ValueError: the point must be on P-256.
    const [px, py, { p, b }] = [big(x), big(y), P256];
    if (px >= p || py >= p || (py * py - (px * px * px - 3n * px + b)) % p !== 0n) fail("Invalid EC key. Point is not on the curve specified.");
    return createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64url(x), y: b64url(y) } });
  }
  if (is(cose.get(3), RS256) && is(cose.get(1), 3)) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!(bytes(n) && bytes(e))) return fail("bad RSA key");
    // cryptography's RSAPublicNumbers checks, in its order.
    const [bn, be] = [big(n), big(e)];
    if (bn < 3n) fail("n must be >= 3.");
    if (be < 3n || be >= bn) fail("e must be >= 3 and < n.");
    if (be % 2n === 0n) fail("e must be odd.");
    return createPublicKey({ format: "jwk", key: { kty: "RSA", n: b64url(n), e: b64url(e) } });
  }
  return fail("unsupported key type");
}

/** `webauthn.verify_assertion`: returns the new signature counter. */
export function verifyAssertion(input: {
  clientDataJSON: Uint8Array; authenticatorData: Uint8Array; signature: Uint8Array;
  challenge: Uint8Array; origins: Set<string>; rpId: string; coseKey: Uint8Array; storedSignCount: number;
}) {
  checkClientData(input.clientDataJSON, "webauthn.get", input.challenge, input.origins);
  const data = parseAuthData(input.authenticatorData);
  if (!equal(data.rpIdHash, createHash("sha256").update(input.rpId).digest())) fail("RP ID mismatch");
  if (!(data.flags & FLAG_UP)) fail("user not present");
  if (!(data.flags & FLAG_UV)) fail("user not verified");
  let cose;
  try {
    cose = loadsCbor(input.coseKey);
  } catch (error) {
    if (error instanceof CborError) fail("malformed stored key");
    throw error;
  }
  if (!(cose instanceof CborMap)) return fail("stored key is not a COSE map");
  const key = publicKey(cose);
  const signed = Buffer.concat([input.authenticatorData, createHash("sha256").update(input.clientDataJSON).digest()]);
  let valid = false;
  try {
    valid = key.asymmetricKeyType === "ec" ? verify("sha256", signed, { key, dsaEncoding: "der" }, input.signature) : verify("sha256", signed, key, input.signature);
  } catch {
    valid = false;
  }
  if (!valid) fail("bad signature");
  // A counter that didn't move forward means a cloned authenticator.
  if ((data.signCount || input.storedSignCount) && data.signCount <= input.storedSignCount) fail("signature counter went backwards");
  return data.signCount;
}
