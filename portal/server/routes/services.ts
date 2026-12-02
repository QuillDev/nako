/**
 * Routes over this machine's own services, answering as server.py does: the owner's environments
 * command, the installed release's update job, and the agent's read-only calls (chat search, its
 * error log, turn timings) over the link tap. None of them touches the hub's own state.
 */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import type { AgentCall } from "../agent-link.ts";
import type { Offline } from "../overview/offline.ts";
import { PyValueError } from "../pyjson.ts";
import { PyFloat } from "../store/python.ts";
import { pyLen, pyStrip } from "../transcript/py.ts";
import { pyFloatOf } from "../voice/voice.ts";
import { EnvironmentsError, type Environments } from "../machine/environments.ts";
import { PyError } from "../machine/py.ts";
import type { ReleaseUpdate } from "../machine/release_update.ts";
import { httpError, HttpError, json, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export type ServicesConfig = { environments: Environments | null; releaseUpdate: ReleaseUpdate | null; call: AgentCall; offline: Offline };

/** `web.HTTPxxx(text=..., content_type="application/json")` with the handler's own compact JSON text. */
const refuse = (status: number, text: string) => new HttpError(new Response(text, { status, headers: { "Content-Type": "application/json; charset=utf-8" } }));
const DECIMAL = /^[0-9]+$/;
const NO_TIMING = '{"error":"This Nako records no turn timing"}';

/** `Portal._timings`: an agent that refuses the call (no such call, or a ValueError) records no timing. */
async function timings(call: AgentCall, method: string, ...args: unknown[]) {
  try {
    return await call(method, ...args);
  } catch (error) {
    if (error instanceof PyValueError) throw refuse(404, NO_TIMING);
    throw error;
  }
}

/** `float(raw)`, or -1 where Python's ValueError is caught. */
function floatOr(raw: string) {
  try {
    return pyFloatOf(raw);
  } catch (error) {
    if (error instanceof PyValueError) return -1;
    throw error;
  }
}

const NO_RELEASE = "this portal doesn't run from an installed release";

export function servicesRoutes(store: Store, origin: Origin, { environments, releaseUpdate, call, offline }: ServicesConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  /** `_auth(handler)`: signed in first, then the handler. */
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };

  const query = (request: Request) => new URL(request.url).searchParams;

  return {
    "GET /api/search": auth(async (request) => {
      const text = query(request).get("q") ?? "";
      if (pyLen(pyStrip(text)) < 2) return json([]);
      try {
        return json(await call("search_sessions", text));
      } catch (error) {
        // No agent connected: the hub's backend answers this read from the session store.
        if (error instanceof LinkConnectionError && error.message === "Nako is offline") return json(offline.searchSessions(text));
        throw error;
      }
    }),
    "GET /api/errors": auth(async (request) => {
      const params = query(request);
      const raw = params.get("before");
      if (raw !== null && (!DECIMAL.test(raw) || raw.length > 16 || !(Number(raw) > 0 && Number(raw) < 2 ** 53))) throw refuse(400, '{"error":"Invalid error cursor"}');
      const before = raw ? Number(raw) : null;
      return json(params.get("shell") !== "0" ? await call("agent_errors", before) : await call("agent_errors", before, false));
    }),
    "GET /api/timings": auth(async (request) => {
      const params = query(request);
      const session = params.get("session") || null;
      const raw = params.get("before");
      const before = raw ? floatOr(raw) : null;
      if ((session && pyLen(session) > 200) || (before !== null && !(before > 0 && before < 2 ** 53))) throw refuse(400, '{"error":"Invalid timings request"}');
      // A Python float: 5.0 goes over the link as 5.0, not 5.
      return json(await timings(call, "turn_timings", session, before !== null && Number.isInteger(before) ? new PyFloat(before) : before));
    }),
    "GET /api/timings/{turn}": auth(async (_request, { turn: raw }) => {
      if (!DECIMAL.test(raw!) || raw!.length > 16) throw refuse(400, '{"error":"Invalid turn"}');
      const big = BigInt(raw!);
      const turn = await timings(call, "turn_timeline", big > BigInt(Number.MAX_SAFE_INTEGER) ? big : Number(big));
      if (turn === null) throw refuse(404, '{"error":"No timing saved for that turn"}');
      return json(turn);
    }),
    "GET /api/environments": auth(async () => {
      if (environments === null) throw httpError(404, "no environments command is set");
      try {
        const listed = await environments.read();
        return json({ ...listed, can_stop: environments.stopArgs !== null });
      } catch (error) {
        if (error instanceof EnvironmentsError) return json({ error: error.message }, 502);
        throw error;
      }
    }),
    "POST /api/environments/{name}/stop": auth(async (_request, { name }) => {
      if (environments === null || environments.stopArgs === null) throw httpError(404, "no stop command is set");
      try {
        await environments.stop(name!);
      } catch (error) {
        if (error instanceof EnvironmentsError) return json({ error: error.message }, 502);
        if (error instanceof PyError && error.type === "LookupError") throw httpError(404, `${name} isn't running`);
        throw error;
      }
      return json({ stopped: name });
    }),
    "GET /api/release": auth(async (request) => {
      const fresh = new URL(request.url).searchParams.get("check") === "1";
      const view = releaseUpdate === null ? null : await releaseUpdate.view(fresh);
      if (view === null) throw httpError(404, NO_RELEASE);
      return json(view);
    }),
    "POST /api/release/update": auth(async () => {
      if (releaseUpdate === null) throw httpError(404, NO_RELEASE);
      try {
        return json(await releaseUpdate.start());
      } catch (error) {
        if (error instanceof PyError && error.type === "ValueError") return json({ error: error.message }, 409);
        throw error;
      }
    }),
  };
}
