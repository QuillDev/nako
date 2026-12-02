/** Passkey registration as the Python portal's webauthn.verify_registration checks it (attestation
 * "none"), with its error messages. The shared checks (client data, flags, RP ID, COSE keys) are the
 * sign-in ones in ../webauthn.ts, so both ceremonies refuse the same things the same way. */
import { createHash } from "node:crypto";
import { CborError, CborMap, decode, loads } from "../cbor.ts";
import { PyValueError } from "../pyjson.ts";
import { checkClientData, equal, FLAG_UP, FLAG_UV, parseAuthData, publicKey } from "../webauthn.ts";

export type Registered = { credentialId: Uint8Array; coseKey: Uint8Array; signCount: number };

const fail = (message: string): never => {
  throw new PyValueError(message);
};

/** `webauthn.verify_registration`: the new credential's id, its COSE key bytes as sent, and its counter. */
export function verifyRegistration(input: {
  clientDataJSON: Uint8Array; attestationObject: Uint8Array; challenge: Uint8Array; origins: Set<string>; rpId: string;
}): Registered {
  checkClientData(input.clientDataJSON, "webauthn.create", input.challenge, input.origins);
  let attestation;
  try {
    attestation = loads(input.attestationObject);
  } catch (error) {
    if (error instanceof CborError) fail("attestation object is not CBOR");
    throw error;
  }
  const raw = attestation instanceof CborMap ? attestation.get("authData") : undefined;
  if (!(raw instanceof Uint8Array)) return fail("attestation object has no authenticator data");
  const data = parseAuthData(raw);
  if (!equal(data.rpIdHash, createHash("sha256").update(input.rpId).digest())) fail("RP ID mismatch");
  if (!(data.flags & FLAG_UP)) fail("user not present");
  if (!(data.flags & FLAG_UV)) fail("user not verified");
  // parse_auth_data only reads a credential when the AT flag is set.
  if (!(data.flags & 0x40)) fail("no attested credential");
  const keyStart = 55 + ((raw[53]! << 8) | raw[54]!);
  const [cose, keyEnd] = decode(raw, keyStart);
  // Rejects keys sign-in couldn't verify with later.
  publicKey(cose as CborMap);
  return { credentialId: raw.slice(55, keyStart), coseKey: raw.slice(keyStart, keyEnd), signCount: data.signCount };
}
