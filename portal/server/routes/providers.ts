/**
 * Settings > Providers, answering as server.py does: the list, and starting or cancelling an account
 * sign-in. Each is a call to the agent through the link tap. The routes that change what's signed in
 * stay on Python: its hub tells every open tab (`providers.changed`) after them.
 */
import type { AgentCall } from "../agent-link.ts";
import { PyValueError } from "../pyjson.ts";
import { json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import { pyGet, pyStr, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";

/** `type(value).__name__` for a parsed JSON value that isn't an object. */
const pyType = (value: unknown) =>
  Array.isArray(value) ? "list" : typeof value === "string" ? "str" : typeof value === "boolean" ? "bool"
    : typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value)) ? "int" : "float";

/** `request.can_read_body`: a body was sent (a length over 0, or chunked). */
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
      const body = hasBody(request) ? await readJson(request, true) : null;
      try {
        // `(body or {}).get("target")` runs inside Python's try: a truthy body that isn't an object
        // has no .get, and that AttributeError comes back as the 502 below.
        if (pyTruthy(body) && !(body instanceof Map)) throw new Error(`'${pyType(body)}' object has no attribute 'get'`);
        const target = body instanceof Map && pyTruthy(body) ? (pyGet(body, "target") ?? null) : null;
        return json(await call("start_account_signin", params.slug!, target));
      } catch (error) {
        if (error instanceof PyValueError) throw error;
        // Python checks the link before the call; offline stays a 503 there, as it does here.
        if ((error as Error).message === "Nako is offline") throw error;
        const message = pyStr((error as Error).message);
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
