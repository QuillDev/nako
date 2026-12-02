import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { Elysia } from "elysia";
import { z } from "zod";

const ttl = 30 * 24 * 3600;
const encoded = z.string().min(1).max(16384).regex(/^[A-Za-z0-9_-]+$/);
const finish = z.object({
  challenge_id: z.string().max(128),
  credential: z.object({ id: encoded, clientDataJSON: encoded, authenticatorData: encoded, signature: encoded }),
});
const random = (size: number) => randomBytes(size).toString("base64url");
const error = (message: string, status: number) => Response.json({ error: message }, { status });

export function loginApp(db: Database, origin: URL, androidCert?: string) {
  const challenges = new Map<string, { challenge: string; expires: number }>();
  const origins = [origin.origin];
  if (androidCert) {
    const hex = androidCert.replaceAll(":", "");
    if (!/^[a-f\d]{64}$/i.test(hex)) throw new Error("Invalid Android signing certificate fingerprint");
    origins.push(`android:apk-key-hash:${Buffer.from(hex, "hex").toString("base64url")}`);
  }
  const secure = origin.protocol === "https:";
  if (!secure && !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))) {
    throw new Error("Portal sign-in requires HTTPS outside localhost");
  }
  const lookup = db.query<{ cose_key: Uint8Array; sign_count: number }, [Uint8Array]>(
    "SELECT cose_key, sign_count FROM credentials WHERE id=?",
  );
  const issue = db.transaction((id: Uint8Array, oldCount: number, newCount: number, key: Uint8Array) => {
    const now = Date.now() / 1000;
    // Verification awaits WebCrypto. Refuse a key removed or changed in the meantime.
    const updated = db.run("UPDATE credentials SET sign_count=?, last_used_at=? WHERE id=? AND sign_count=? AND cose_key=?", [newCount, now, id, oldCount, key]);
    if (!updated.changes) return null;
    const token = random(32);
    db.run("DELETE FROM logins WHERE expires_at<?", [now]);
    db.run("INSERT INTO logins(token_hash,credential_id,created_at,expires_at) VALUES (?,?,?,?)", [createHash("sha256").update(token).digest("hex"), id, now, now + ttl]);
    return token;
  });
  return new Elysia().headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" })
    .onRequest(({ request }) => {
      if (request.headers.get("Origin") !== origin.origin) return error("bad origin", 403);
    })
    .post("/api/login/options", () => {
      const now = Date.now();
      for (const [id, entry] of challenges) {
        if (entry.expires > now) break;
        challenges.delete(id);
      }
      if (challenges.size >= 4096) return error("Too many pending sign-ins. Try again later.", 429);
      const id = random(16), challenge = random(32);
      challenges.set(id, { challenge, expires: now + 300_000 });
      return { challenge_id: id, publicKey: { challenge, rpId: origin.hostname, userVerification: "required", allowCredentials: [], timeout: 300_000 } };
    })
    .post("/api/login/finish", async ({ body, set }) => {
      const entry = challenges.get(body.challenge_id);
      challenges.delete(body.challenge_id);
      if (!entry || entry.expires <= Date.now()) return error("That sign-in attempt expired. Try again.", 400);
      const { id, ...response } = body.credential;
      const rawId = Buffer.from(id, "base64url");
      const stored = lookup.get(rawId);
      if (!stored) return error("This passkey isn't registered here.", 403);
      let count: number;
      try {
        const client = JSON.parse(Buffer.from(response.clientDataJSON, "base64url").toString());
        if (client.crossOrigin) return error("cross-origin ceremony", 400);
        const result = await verifyAuthenticationResponse({
          response: { id, rawId: id, type: "public-key", response, clientExtensionResults: {} },
          credential: { id, publicKey: Uint8Array.from(stored.cose_key), counter: stored.sign_count },
          expectedOrigin: origins, expectedChallenge: entry.challenge, expectedRPID: origin.hostname, requireUserVerification: true,
        });
        if (!result.verified) return error("Invalid passkey assertion", 400);
        count = result.authenticationInfo.newCounter;
      } catch {
        return error("Invalid passkey assertion", 400);
      }
      const token = issue.immediate(rawId, stored.sign_count, count, stored.cose_key);
      if (!token) return error("Passkey changed. Try again.", 400);
      set.headers["Set-Cookie"] = `${secure ? "__Host-portal" : "portal"}=${token}; Path=/; Max-Age=${ttl}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
      return { ok: true };
    }, { body: finish });
}
