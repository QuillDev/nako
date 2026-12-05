/**
 * Adding a passkey (`POST /api/register/options`, `POST /api/register/finish`), answering as
 * auth_routes.py does: with a setup link when nobody is signed in, or as the signed-in owner. And the
 * desktop app's sign-in through the browser (`POST /api/desktop/link`, `GET /api/desktop/session`):
 * the signed-in browser approves a PKCE challenge, the app trades the one-time code and its verifier
 * for its own login.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { verifyRegistration } from "../auth/register.ts";
import { CHALLENGE_TTL, type Ceremonies } from "../login.ts";
import { androidOrigin, b64url, unb64url } from "../webauthn.ts";
import { httpError, json, readJson, cookies, requireLogin, setCookie, type Handler, type Origin } from "../reply.ts";
import { PyValueError } from "../pyjson.ts";
import { isDict, pyGet, pySlice, pyStr, pyTruthy } from "../store/python.ts";
import { LOGIN_TTL, type Store } from "../store/store.ts";

const ES256 = -7;
const RS256 = -257;
const LABEL_MAX = 60;
// How long the desktop app has to collect a browser-approved sign-in.
const HANDOFF_TTL = 120;
// Python's re: $ also matches before a final newline.
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}\n?$/;

/** `body.get(...)` on JSON that isn't an object is an AttributeError in Python: a 500. */
function object(body: unknown) {
  if (!isDict(body)) throw new TypeError("body is not an object");
  return body;
}

/** A setup link token as store.py hashes it: anything truthy that isn't a str has no .encode(), a 500. */
function setupToken(value: unknown) {
  if (!pyTruthy(value)) return null;
  if (typeof value !== "string") throw new TypeError("setup is not a string");
  return value;
}

export function signupRoutes(store: Store, origin: Origin, ceremonies: Ceremonies, androidCert?: string): Record<string, Handler> {
  const secure = origin.scheme === "https";
  const cookie = secure ? "__Host-portal" : "portal";
  const origins = new Set([origin.origin]);
  if (androidCert) origins.add(androidOrigin(androidCert));
  const signedIn = (request: Request) => store.login(cookies(request).get(cookie));
  // Desktop sign-ins the browser approved, waiting for the app: code -> challenge, passkey, expiry.
  const handoffs = new Map<string, { challenge: string; credential: Uint8Array; expires: number }>();
  const clock = store.clock;
  const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location } });

  return {
    "POST /api/register/options": async (request) => {
      const body = object(await readJson(request, true));
      const setup = pyGet(body, "setup");
      const owner = signedIn(request);
      if (owner === null && !store.setupLinkValid(setupToken(setup))) throw httpError(403, "This setup link is invalid or used up.");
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
      const body = object(await readJson(request, true));
      const entry = ceremonies.take(pyGet(body, "challenge_id"), "register");
      const setup = entry.setup ?? null;
      if (setup === null && signedIn(request) === null) throw httpError(403);
      const given = pyTruthy(pyGet(body, "credential")) ? pyGet(body, "credential") : {};
      if (!isDict(given)) throw new TypeError("credential is not an object");
      const registered = verifyRegistration({
        clientDataJSON: unb64url(pyGet(given, "clientDataJSON", "")),
        attestationObject: unb64url(pyGet(given, "attestationObject", "")),
        challenge: entry.challenge,
        origins,
        rpId: origin.hostname,
      });
      if (setup !== null && !store.useSetupLink(setup as string)) throw httpError(403, "This setup link was already used.");
      const label = pySlice(pyStr(pyTruthy(pyGet(body, "label")) ? pyGet(body, "label") : "passkey"), LABEL_MAX);
      store.addCredential(registered.credentialId, registered.coseKey, registered.signCount, label);
      const response = json({ ok: true });
      setCookie(response, cookie, store.startLogin(registered.credentialId), { maxAge: LOGIN_TTL, secure });
      return response;
    },
    "POST /api/desktop/link": async (request) => {
      const credential = requireLogin(store, request, cookie);
      const body = object(await readJson(request, true));
      const challenge = pyStr(pyTruthy(pyGet(body, "challenge")) ? pyGet(body, "challenge") : "");
      if (!PKCE_CHALLENGE.test(challenge)) throw new PyValueError("That sign-in request is malformed");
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
