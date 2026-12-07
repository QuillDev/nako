/** Settings > Providers read & account sign-in initiation routes. */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import type { AgentCall } from "../agent-link.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

const hasBody = (request: Request) => request.headers.has("transfer-encoding") || Number(request.headers.get("content-length") ?? 0) > 0;

export function providersRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  return {
    "GET /api/providers": async (request) => {
      signedIn(request);
      return json(await call("providers"));
    },
    "POST /api/providers/{slug}/accounts/signin": async (request, params) => {
      signedIn(request);
      const body = hasBody(request) ? await readJson(request) : null;
      try {
        const target = isRecord(body) ? (body.target ?? null) : null;
        return json(await call("start_account_signin", params.slug!, target));
      } catch (error) {
        if (error instanceof BadRequestError || error instanceof LinkConnectionError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`portal: account sign-in failed to start: ${message}`);
        return json({ error: message || "That sign-in didn't start" }, 502);
      }
    },
    "POST /api/providers/{slug}/accounts/signin/{attempt}/cancel": async (request, params) => {
      signedIn(request);
      await call("cancel_account_signin", params.slug!, params.attempt!);
      return json({ ok: true });
    },
  };
}
