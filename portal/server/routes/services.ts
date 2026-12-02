/**
 * Routes over this machine's own services, answering as server.py does: the owner's environments
 * command and the installed release's update job. Each touches only config and a library, never the agent.
 */
import { EnvironmentsError, type Environments } from "../machine/environments.ts";
import { PyError } from "../machine/py.ts";
import type { ReleaseUpdate } from "../machine/release_update.ts";
import { httpError, json, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export type ServicesConfig = { environments: Environments | null; releaseUpdate: ReleaseUpdate | null };

const NO_RELEASE = "this portal doesn't run from an installed release";

export function servicesRoutes(store: Store, origin: Origin, { environments, releaseUpdate }: ServicesConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  /** `_auth(handler)`: signed in first, then the handler. */
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };

  return {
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
