/** Passkey registration and desktop PKCE login handoff routes. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { verifyRegistration } from "../auth/register.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { CHALLENGE_TTL, type Ceremonies } from "../login.ts";
import { cookies, httpError, json, jsonObject as object, readJson, requireLogin, setCookie, type Handler, type Origin } from "../reply.ts";
import { LOGIN_TTL, type Store } from "../store/store.ts";
import { androidOrigin, b64url, unb64url } from "../webauthn.ts";

const ES256 = -7;
const RS256 = -257;
const LABEL_MAX = 60;
const HANDOFF_TTL = 120;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function signupRoutes(store: Store, origin: Origin, ceremonies: Ceremonies, androidCert?: string): Record<string, Handler> {
  const secure = origin.scheme === "https";
  const cookie = secure ? "__Host-portal" : "portal";
  const origins = new Set([origin.origin]);
  if (androidCert) origins.add(androidOrigin(androidCert));
  const signedIn = (request: Request) => store.login(cookies(request).get(cookie));
  const handoffs = new Map<string, { challenge: string; credential: Uint8Array; expires: number }>();
  const clock = store.clock;
  const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location } });

  return {
    "POST /api/register/options": async (request) => {
      const body = object(await readJson(request));
      const setup = typeof body.setup === "string" && body.setup ? body.setup : null;
      const owner = signedIn(request);
      if (owner === null && !store.setupLinkValid(setup)) throw httpError(403, "This setup link is invalid or used up.");
      let userId = store.meta("user_id");
      if (userId === null) {
        userId = b64url(randomBytes(16));
        store.setMeta("user_id", userId);
      }
      const { id, challenge } = ceremonies.start("register", owner === null ? setup : null);
      return json({
        challenge_id: id,
        publicKey: {
          challenge: b64url(challenge),
          rp: { id: origin.hostname, name: "Nako" },
          user: { id: userId, name: "owner", displayName: "Nako" },
          pubKeyCredParams: [{ type: "public-key", alg: ES256 }, { type: "public-key", alg: RS256 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          attestation: "none",
          excludeCredentials: store.credentials().map((c) => ({ type: "public-key", id: b64url(c.id) })),
          timeout: CHALLENGE_TTL * 1000,
        },
      });
    },
    "POST /api/register/finish": async (request) => {
      const body = object(await readJson(request));
      const entry = ceremonies.take(body.challenge_id, "register");
      const setup = typeof entry.setup === "string" ? entry.setup : null;
      if (setup === null && signedIn(request) === null) throw httpError(403);
      const given = body.credential ?? {};
      if (!isRecord(given)) throw new BadRequestError("credential is not an object");
      const registered = verifyRegistration({
        clientDataJSON: unb64url(given.clientDataJSON ?? ""),
        attestationObject: unb64url(given.attestationObject ?? ""),
        challenge: entry.challenge,
        origins,
        rpId: origin.hostname,
      });
      if (setup !== null && !store.useSetupLink(setup)) throw httpError(403, "This setup link was already used.");
      const label = Array.from(typeof body.label === "string" && body.label ? body.label : "passkey").slice(0, LABEL_MAX).join("");
      store.addCredential(registered.credentialId, registered.coseKey, registered.signCount, label);
      const response = json({ ok: true });
      setCookie(response, cookie, store.startLogin(registered.credentialId), { maxAge: LOGIN_TTL, secure });
      return response;
    },
    "POST /api/desktop/link": async (request) => {
      const credential = requireLogin(store, request, cookie);
      const body = object(await readJson(request));
      const challenge = typeof body.challenge === "string" ? body.challenge : "";
      if (!PKCE_CHALLENGE.test(challenge)) throw new BadRequestError("That sign-in request is malformed");
      const now = clock();
      for (const [code, entry] of handoffs) if (entry.expires < now) handoffs.delete(code);
      const code = randomBytes(32).toString("base64url");
      handoffs.set(code, { challenge, credential, expires: now + HANDOFF_TTL });
      return json({ code });
    },
    "GET /api/desktop/session": (request) => {
      const query = new URL(request.url).searchParams;
      const code = query.get("code") ?? "";
      const entry = handoffs.get(code);
      handoffs.delete(code);
      const proof = Buffer.from(b64url(createHash("sha256").update(query.get("verifier") ?? "", "utf8").digest()));
      const challenge = Buffer.from(entry?.challenge ?? "");
      const valid = entry !== undefined && entry.expires >= clock()
        && proof.length === challenge.length && timingSafeEqual(proof, challenge)
        && store.credential(entry.credential) !== null;
      if (!valid) return redirect("/#signin=failed");
      const response = redirect("/");
      setCookie(response, cookie, store.startLogin(entry.credential), { maxAge: LOGIN_TTL, secure });
      return response;
    },
  };
}
