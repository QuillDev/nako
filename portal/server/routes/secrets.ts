/**
 * The agent's secrets, answering as server.py does: the list, a call to the agent through the link tap.
 */
import type { AgentCall } from "../agent-link.ts";
import { json, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

const MISSING = "The agent-secrets plugin isn't installed";

export function secretsRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  return {
    "GET /api/secrets": async (request) => {
      signedIn(request);
      const listed = await call("secrets");
      if (listed === null) return json({ error: MISSING }, 404);
      return json(listed);
    },
  };
}
