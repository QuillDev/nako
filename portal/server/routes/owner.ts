/** Owner identity, backend selector, gateway restart panel, and profile switching routes. */
import { BadRequestError, isRecord } from "../errors.ts";
import type { Frame, Hub } from "../hub/api.ts";
import { RestartPanel, type PanelClock, type PanelPortal } from "../machine/restart_panel.ts";
import { cookies, httpError, json, jsonObject as object, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export type OwnerHub = Pick<Hub, "connected" | "inboxes" | "backend" | "invalidateModels"> & { broadcast(frame: Frame): Promise<void> };
export type Backends = { backendState(): unknown; setActiveBackend(name: unknown): Promise<unknown> };

export type OwnerState = {
  hub: OwnerHub;
  backends: Backends | null;
  panel: RestartPanel;
  shown: { clear(): void };
  chatRefs?: { clear(): void } | null;
  inspector?: { reset?(): void } | null;
  prs?: { invalidateHome?(): void } | null;
  environments?: unknown;
  machineLoad?: unknown;
};

export function restartPanel(store: Store, hub: Pick<OwnerHub, "connected" | "backend">, ops: PanelPortal["ops"], clock?: PanelClock) {
  const portal: PanelPortal = {
    store,
    hub: {
      get connected() {
        return hub.connected;
      },
      backend: {
        restart_work: () => hub.backend("restart_work"),
        restart_thread: (row, resume) => hub.backend("restart_thread", row, resume),
        gateway_handoff: () => hub.backend("gateway_handoff"),
      },
    },
    ops,
  };
  return new RestartPanel(portal, clock);
}

export function ownerRoutes(store: Store, origin: Origin, state: OwnerState): Record<string, Handler> {
  const { hub, backends, panel, shown, chatRefs = null, inspector = null, prs = null } = state;
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const require = (request: Request) => requireLogin(store, request, cookie);

  function resetReaders() {
    inspector?.reset?.();
    prs?.invalidateHome?.();
  }

  function picker() {
    if (backends === null) throw httpError(404, "this portal has one backend");
    return backends;
  }

  return {
    "GET /api/me": async (request) => {
      const signed = store.login(cookies(request).get(cookie)) !== null;
      const me: Record<string, unknown> = { signed_in: signed, has_passkeys: store.hasCredentials(), connected: hub.connected, origin: origin.origin };
      if (signed) {
        me.name = store.meta("name", "");
        me.environments = state.environments !== null && state.environments !== undefined;
        me.machine_load = state.machineLoad !== null && state.machineLoad !== undefined;
        if (backends !== null) me.backend = backends.backendState();
        me.prs = prs !== null;
      }
      return json(me);
    },
    "GET /api/backend": async (request) => {
      require(request);
      return json(picker().backendState());
    },
    "POST /api/backend": async (request) => {
      require(request);
      const body = object(await readJson(request));
      const answer = await picker().setActiveBackend(typeof body.backend === "string" ? body.backend : "");
      shown.clear();
      chatRefs?.clear();
      resetReaders();
      return json(answer);
    },
    "GET /api/gateway/restart": (request) => restart(request, false),
    "POST /api/gateway/restart": (request) => restart(request, true),
    "POST /api/profile": async (request) => {
      require(request);
      const body = object(await readJson(request));
      const profile = await hub.backend("use_profile", typeof body.profile === "string" ? body.profile : "");
      if (!isRecord(profile)) throw new BadRequestError("invalid profile response");
      const name = profile.profile;
      store.setMeta("profile", name);
      hub.inboxes = null;
      hub.invalidateModels();
      shown.clear();
      chatRefs?.clear();
      await hub.broadcast({ kind: "profile.changed", profile: name } as Frame);
      return json(profile);
    },
  };

  async function restart(request: Request, post: boolean) {
    require(request);
    const body = post ? await readJson(request) : null;
    return json(await panel.request(body));
  }
}
