/** Settings > Secrets: list, reveal, set, and remove routes. */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { privateWrite } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { httpError, json, jsonObject, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export const MISSING_SECRETS = "The agent-secrets plugin isn't installed";

type SecretsHub = Pick<Hub, "connected" | "secrets" | "secret" | "setSecret" | "removeSecret">;

export function secretsRoutes(store: Store, origin: Origin, hub: SecretsHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const available = async () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
    const listed = await hub.secrets();
    if (listed === null) throw httpError(404, MISSING_SECRETS);
    return listed;
  };

  return {
    "GET /api/secrets": auth(async () => json(await available())),
    "GET /api/secrets/{name}": auth(async (_request, { name }) => {
      await available();
      const value = await hub.secret(name!);
      if (value === null) return json({ error: `No secret named ${name}` }, 404);
      return json({ name, value });
    }),
    "POST /api/secrets/{name}": auth(async (request, { name }) => {
      await available();
      const body = jsonObject(await readJson(request));
      await privateWrite(() => hub.setSecret(name, body.value, body.note ?? null), body.value);
      return json({ ok: true });
    }),
    "POST /api/secrets/{name}/remove": auth(async (_request, { name }) => {
      await available();
      return json({ removed: await hub.removeSecret(name) });
    }),
  };
}
