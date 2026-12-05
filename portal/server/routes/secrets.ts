/**
 * The agent's secrets, answering as server.py does: the list and one value, each a call to the agent
 * through the link tap. Setting and removing stay in Python: they tell every open app through the
 * hub's broadcast (`hub.secrets_changed`).
 */
import type { AgentCall } from "../agent-link.ts";
import { json, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export const MISSING_SECRETS = "The agent-secrets plugin isn't installed";

export function secretsRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  return {
    "GET /api/secrets": async (request) => {
      signedIn(request);
      const listed = await call("secrets");
      if (listed === null) return json({ error: MISSING_SECRETS }, 404);
      return json(listed);
    },
    "GET /api/secrets/{name}": async (request, params) => {
      signedIn(request);
      // `_secrets`: whether the plugin is installed is its own call, before the read.
      if ((await call("secrets")) === null) return json({ error: MISSING_SECRETS }, 404);
      const name = params.name!;
      const value = await call("secret", name);
      if (value === null) return json({ error: `No secret named ${name}` }, 404);
      return json({ name, value });
    },
  };
}
