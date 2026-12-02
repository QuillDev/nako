/** Passkey sign-in checks as the Python portal's webauthn.py makes them, with its error messages. */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { CborError, CborMap, decode, loads as loadsCbor } from "./cbor.ts";
import { isDict, loads, PyValueError } from "./pyjson.ts";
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

/** `json.loads(bytes)` for client data: UTF-8 (a BOM allowed); anything it can't read is "not JSON". */
function clientData(raw: Uint8Array) {
  const bom = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  try {
    return loads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bom ? raw.slice(3) : raw));
  } catch (error) {
    if (error instanceof PyValueError || error instanceof TypeError) return fail("client data is not JSON");
    throw error;
  }
}

function checkClientData(raw: Uint8Array, ceremony: string, challenge: Uint8Array, origins: Set<string>) {
  const client = clientData(raw);
  // Python calls client.get(...): JSON that isn't an object is an AttributeError, a 500.
  if (!isDict(client)) throw new Error("client data is not an object");
  if (client.type !== ceremony) fail("wrong ceremony type");
  if (!equal(unb64url(pyStr(client.challenge ?? "")), challenge)) fail("challenge mismatch");
  const origin = client.origin ?? null;
  // `origin in set`: a list or dict is unhashable, a TypeError, a 500.
  if (typeof origin === "object" && origin !== null) throw new Error("unhashable origin");
  if (typeof origin !== "string" || !origins.has(origin)) fail("origin mismatch");
  if (pyTruthy(client.crossOrigin ?? null)) fail("cross-origin ceremony");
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

function publicKey(cose: CborMap): KeyObject {
  const alg = cose.get(3), kty = cose.get(1);
  const bytes = (value: unknown) => value instanceof Uint8Array;
  if (alg === ES256 && kty === 2 && cose.get(-1) === 1) {
    const x = cose.get(-2), y = cose.get(-3);
    if (!(bytes(x) && bytes(y) && (x as Uint8Array).length === 32 && (y as Uint8Array).length === 32)) fail("bad EC2 key");
    return createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64url(x as Uint8Array), y: b64url(y as Uint8Array) } });
  }
  if (alg === RS256 && kty === 3) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!(bytes(n) && bytes(e))) fail("bad RSA key");
    return createPublicKey({ format: "jwk", key: { kty: "RSA", n: b64url(n as Uint8Array), e: b64url(e as Uint8Array) } });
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
