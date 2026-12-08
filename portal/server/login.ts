/** Passkey sign-in (`POST /api/login/options`, `POST /api/login/finish`). */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { BadRequestError, isRecord } from "./errors.ts";
import { httpError, json, jsonObject, portalOrigin, readJson, setCookie, type Handler } from "./reply.ts";
import { androidOrigin, b64url, unb64url, verifyAssertion } from "./webauthn.ts";

export const CHALLENGE_TTL = 300;
const LOGIN_TTL = 30 * 24 * 3600;

export type Ceremony = { kind: "login" | "register"; challenge: Uint8Array; expires: number; setup?: unknown };

/**
 * Pending passkey ceremonies, held in memory: a restart forgets them. Sign-in and registration
 * share one table, and each entry only finishes the kind of ceremony that started it.
 */
export class Ceremonies {
  private readonly entries = new Map<string, Ceremony>();
  constructor(private readonly clock: () => number) {}

  start(kind: Ceremony["kind"], setup?: unknown) {
    const now = this.clock();
    for (const [id, entry] of this.entries) if (entry.expires < now) this.entries.delete(id);
    const id = randomBytes(16).toString("base64url");
    const challenge = randomBytes(32);
    this.entries.set(id, { kind, challenge, expires: now + CHALLENGE_TTL, ...(kind === "register" ? { setup } : {}) });
    return { id, challenge };
  }

  /** Take and consume the ceremony `cid` once: missing, expired, or wrong kind throws 400. */
  take(cid: unknown, kind: Ceremony["kind"]) {
    const key = typeof cid === "string" ? cid : "";
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry || entry.kind !== kind || entry.expires < this.clock()) {
      throw new BadRequestError("That sign-in attempt expired. Try again.");
    }
    return entry;
  }
}

export function loginRoutes(
  db: Database,
  configuredOrigin: string,
  androidCert?: string,
  clock = () => Date.now() / 1000,
  ceremonies = new Ceremonies(clock),
): Record<string, Handler> {
  const origin = portalOrigin(configuredOrigin);
  const origins = new Set([origin.origin]);
  if (androidCert) origins.add(androidOrigin(androidCert));
  const secure = origin.scheme === "https";
  const cookie = secure ? "__Host-portal" : "portal";

  const credential = db.query<{ cose_key: Uint8Array; sign_count: number }, [Uint8Array]>("SELECT cose_key, sign_count FROM credentials WHERE id=?");
  const startLogin = db.transaction((id: Uint8Array) => {
    const token = randomBytes(32).toString("base64url");
    const now = clock();
    db.run("DELETE FROM logins WHERE expires_at<?", [now]);
    db.run("INSERT INTO logins (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
      createHash("sha256").update(token).digest("hex"), id, now, now + LOGIN_TTL,
    ]);
    return token;
  });

  return {
    "POST /api/login/options": () => {
      const { id, challenge } = ceremonies.start("login");
      return json({
        challenge_id: id,
        publicKey: { challenge: b64url(challenge), rpId: origin.hostname, userVerification: "required", allowCredentials: [], timeout: CHALLENGE_TTL * 1000 },
      });
    },
    "POST /api/login/finish": async (request) => {
      const body = jsonObject(await readJson(request));
      const entry = ceremonies.take(body.challenge_id, "login");
      const given = body.credential ?? {};
      if (!isRecord(given)) throw new BadRequestError("credential is not an object");
      const id = unb64url(given.id ?? "");
      const stored = credential.get(id);
      if (!stored) throw httpError(403, "This passkey isn't registered here.");
      const count = verifyAssertion({
        clientDataJSON: unb64url(given.clientDataJSON ?? ""),
        authenticatorData: unb64url(given.authenticatorData ?? ""),
        signature: unb64url(given.signature ?? ""),
        challenge: entry.challenge,
        origins,
        rpId: origin.hostname,
        coseKey: stored.cose_key,
        storedSignCount: stored.sign_count,
      });
      db.run("UPDATE credentials SET sign_count=?, last_used_at=? WHERE id=?", [count, clock(), id]);
      const response = json({ ok: true });
      setCookie(response, cookie, startLogin.immediate(id), { maxAge: LOGIN_TTL, secure });
      return response;
    },
  };
}
