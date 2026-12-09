/** Owner settings routes: passkeys, greeting name, model picks, inbox, and push. */
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BadRequestError, isRecord, squash } from "../errors.ts";
import { json, jsonObject as object, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import { b64url } from "../webauthn.ts";

const NAME_MAX = 40;

function vapidPublicKey(data: string) {
  const jwk = createPrivateKey(readFileSync(join(data, "vapid.pem"))).export({ format: "jwk" });
  return b64url(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]));
}

export type AccountConfig = { data: string; stateDb: StateDbPool };

export function accountRoutes(store: Store, origin: Origin, { data, stateDb }: AccountConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const activeProfile = () => String(store.meta("profile", "default") || "default");
  let vapid: string | undefined;

  return {
    "GET /api/passkeys": (request) => {
      const current = signedIn(request);
      return json(store.credentials().map((c) => ({
        id: b64url(c.id), label: c.label, created_at: c.created_at, last_used_at: c.last_used_at, current: Buffer.from(c.id).equals(current),
      })));
    },
    "POST /api/me/name": async (request) => {
      signedIn(request);
      const body = object(await readJson(request));
      const name = Array.from(squash(typeof body.name === "string" ? body.name : "")).slice(0, NAME_MAX).join("");
      store.setMeta("name", name);
      return json({ name });
    },
    "GET /api/model-picks": async (request) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).modelPicks(activeProfile()));
    },
    "POST /api/model-picks/presets": async (request) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).putModelPreset(await readJson(request), activeProfile()));
    },
    "POST /api/model-picks/presets/{id}/remove": async (request, params) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).removeModelPreset(params.id, activeProfile()));
    },
    "POST /api/model-picks/favorites": async (request) => {
      signedIn(request);
      return json(await (await stateDb.portalState()).toggleModelFavorite(await readJson(request), activeProfile()));
    },
    "GET /api/inbox": (request) => {
      signedIn(request);
      return json(store.inbox());
    },
    "GET /api/push/key": (request) => {
      signedIn(request);
      vapid ??= vapidPublicKey(data);
      return json({ key: vapid });
    },
    "POST /api/push/subscribe": async (request) => {
      signedIn(request);
      const body = object(await readJson(request));
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
      const keys = body.keys ?? {};
      if (!isRecord(keys)) throw new BadRequestError("keys is not an object");
      let scheme: string;
      try {
        scheme = new URL(endpoint).protocol.slice(0, -1);
      } catch {
        throw new BadRequestError("That isn't a push subscription");
      }
      if (scheme !== "https" || !keys.p256dh || !keys.auth) throw new BadRequestError("That isn't a push subscription");
      store.addPush(endpoint, { p256dh: String(keys.p256dh), auth: String(keys.auth) });
      return json({ ok: true });
    },
  };
}
