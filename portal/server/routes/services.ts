/** Routes for local machine services: chat search, environments command, and release updates. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import type { AgentCall } from "../agent-link.ts";
import { ReleaseQuery, SearchQuery } from "../contracts/workspace.ts";
import { BadRequestError } from "../errors.ts";
import { EnvironmentNotFoundError, EnvironmentsError, type Environments } from "../machine/environments.ts";
import type { ReleaseUpdate } from "../machine/release_update.ts";
import type { Offline } from "../overview/offline.ts";
import { httpError, json, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export type ServicesConfig = { environments: Environments | null; releaseUpdate: ReleaseUpdate | null; call: AgentCall; offline: Offline };

const NO_RELEASE = "this portal doesn't run from an installed release";

export function servicesRoutes(store: Store, origin: Origin, { environments, releaseUpdate, call, offline }: ServicesConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };

  return {
    "GET /api/search": auth(async (request) => {
      const text = readQuery(request, SearchQuery).q ?? "";
      if (Array.from(text.trim()).length < 2) return json([]);
      try {
        return json(await call("search_sessions", text));
      } catch (error) {
        if (error instanceof LinkConnectionError && error.message === "Nako is offline") {
          return json(await offline.searchSessions(text, String(store.meta("profile", "default") || "default")));
        }
        throw error;
      }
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
        if (error instanceof EnvironmentNotFoundError) throw httpError(404, `${name} isn't running`);
        throw error;
      }
      return json({ stopped: name });
    }),
    "GET /api/release": auth(async (request) => {
      const fresh = readQuery(request, ReleaseQuery).check === "1";
      const view = releaseUpdate === null ? null : await releaseUpdate.view(fresh);
      if (view === null) throw httpError(404, NO_RELEASE);
      return json(view);
    }),
    "POST /api/release/update": auth(async () => {
      if (releaseUpdate === null) throw httpError(404, NO_RELEASE);
      try {
        return json(await releaseUpdate.start());
      } catch (error) {
        if (error instanceof BadRequestError) return json({ error: error.message }, 409);
        throw error;
      }
    }),
  };
}
