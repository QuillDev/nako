import { randomBytes } from "node:crypto";
import type { z } from "zod";
import { MasterPasswordWrite, VaultUnlock, type VaultScope } from "../contracts/settings.ts";
import { httpError, json, PASSKEY_EXTENSION_ORIGIN, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

type Scope = z.infer<typeof VaultScope>;
type Session = { client: string; expires: number; grant?: { scope: Scope; expires: number } };
const key = "nakopass-master-hash";

// One owner vault across clients. Only the salted hash survives a restart.
export function vaultPassword(store: Store, portal: Origin, cookie: string) {
  const sessions = new Map<string, Session>();
  const hash = () => store.meta(key) as string | null;
  let attempts: number[] = [];
  let pending = 0;

  function owner(request: Request) {
    if (store.account(requireLogin(store, request, cookie)).role !== "owner") throw httpError(403);
  }
  function client(request: Request) {
    if (portal.scheme !== "https") throw httpError(403);
    const origin = request.headers.get("Origin");
    if (request.headers.get("X-Nako-Extension") === "1" &&
        (origin === PASSKEY_EXTENSION_ORIGIN || (!origin && request.method === "GET"))) return "chrome";
    if (request.headers.get("X-Nako-Client") === "android" && origin === portal.origin && !request.headers.has("Sec-Fetch-Mode")) return "android";
    throw httpError(403);
  }
  function session(request: Request) {
    const token = request.headers.get("X-Nako-Vault") ?? "";
    const current = sessions.get(token);
    if (!current || current.expires <= store.clock() || current.client !== client(request)) throw httpError(401, "Unlock nakopass");
    return current;
  }
  const auth = (handler: Handler): Handler => (request, params) => {
    if (request.headers.has("X-Nako-Vault")) session(request);
    else owner(request);
    return handler(request, params);
  };

  // Count in-flight checks too. All clients share the same limit and memory budget.
  async function check(password: string, expected: string) {
    const now = store.clock();
    attempts = attempts.filter(at => at > now - 60);
    if (attempts.length + pending >= 8 || pending >= 2) throw httpError(429, "Too many attempts. Try again in a minute.");
    pending++;
    try {
      if (!password || password.length > 1024 || !await Bun.password.verify(password, expected)) {
        attempts.push(store.clock());
        throw httpError(403, "Incorrect master password. Try again.");
      }
      if (hash() !== expected) throw httpError(409, "Master password changed. Try again.");
    } finally {
      pending--;
    }
  }

  // A vault session alone never counts as fresh user verification.
  function verify(request: Request, action: string, site: { origin: string; rp_id?: string | undefined; challenge: string }) {
    const current = session(request);
    const grant = current.grant;
    delete current.grant;
    if (!grant || grant.expires <= store.clock() || grant.scope.action !== action || grant.scope.origin !== site.origin ||
        grant.scope.rp_id !== site.rp_id || grant.scope.challenge !== site.challenge) throw httpError(403);
  }

  const routes: Record<string, Handler> = {
    "GET /api/nakopass/password": request => {
      owner(request);
      if (portal.scheme !== "https") throw httpError(403);
      return json({ configured: !!hash() });
    },
    "POST /api/nakopass/password": async request => {
      owner(request);
      if (portal.scheme !== "https") throw httpError(403);
      const { current, password } = await readBody(request, MasterPasswordWrite);
      if (password.length > 1024 || [...password].length < 15 || !password.trim()) throw httpError(400, "Use at least 15 characters.");
      const previous = hash();
      if (previous) await check(current ?? "", previous);
      const encoded = await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 });
      owner(request);
      if (hash() !== previous) throw httpError(409, "Master password changed. Try again.");
      store.setMeta(key, encoded);
      sessions.clear();
      attempts = [];
      return json({ ok: true });
    },
    "POST /api/nakopass/unlock": async request => {
      const kind = client(request);
      const { password, scope } = await readBody(request, VaultUnlock);
      if (scope && (kind !== "chrome" || scope.challenge.length > 2048 || scope.origin.length > 512 || scope.rp_id.length > 255)) throw httpError(400);
      const expected = hash();
      if (!expected) throw httpError(409, "Set your master password in Portal → Settings → Account first.");
      await check(password, expected);
      const now = store.clock();
      for (const [token, entry] of sessions) if (entry.expires <= now) sessions.delete(token);
      if (sessions.size >= 128) throw httpError(429, "Too many active sessions. Lock another client first.");
      const token = randomBytes(32).toString("base64url");
      const entry: Session = { client: kind, expires: now + 900 };
      if (scope) entry.grant = { scope, expires: now + 120 };
      sessions.set(token, entry);
      return json({ token });
    },
    "POST /api/nakopass/lock": request => {
      session(request);
      sessions.delete(request.headers.get("X-Nako-Vault")!);
      return json({ ok: true });
    },
  };
  return { auth, routes, verify };
}
