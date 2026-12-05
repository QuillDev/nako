/**
 * Who's signed in and what the portal is connected to, answering as server.py does: who-am-I, the
 * backend picker, the gateway restart panel and the profile switch. Each takes the hub (hub/api.ts),
 * the store and the server-level state server.py keeps on `self`.
 */
import { LinkConnectionError, ValueError } from "../../../agent/src/transports/portal-peer.ts";
import type { Frame, Hub } from "../hub/api.ts";
import { RestartPanel, type PanelClock, type PanelPortal } from "../machine/restart_panel.ts";
import { PyError } from "../machine/py.ts";
import { PyValueError } from "../pyjson.ts";
import { cookies, httpError, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import { isDict, pyGet, pyItem, pyStr, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";

/** The hub as these routes use it. */
export type OwnerHub = Pick<Hub, "connected" | "inboxes" | "backend" | "invalidateModels"> & { broadcast(frame: Frame): Promise<void> };
/** `GatewayLink`'s named backends, where `hub.backend` has `backend_state` (hub/link.ts). */
export type Backends = { backendState(): unknown; setActiveBackend(name: unknown): Promise<unknown> };

export type OwnerState = {
  hub: OwnerHub;
  /** The link's backend picker, or null where `hub.backend` has no `backend_state` (a 404). */
  backends: Backends | null;
  /** `Portal.restart_panel` (see `restartPanel`). */
  panel: RestartPanel;
  /** `Portal.shown`: the files each chat's transcript shows, forgotten on a profile or backend switch. */
  shown: { clear(): void };
  /** Shared session <-> chat resolver, cleared on a profile or backend switch. */
  chatRefs?: { clear(): void } | null;
  /** `Portal.inspector` and `Portal.prs`: reset when the backend moves; `prs` is also /api/me's flag. */
  inspector?: { reset?(): void } | null;
  prs?: { invalidateHome?(): void } | null;
  /** `Portal.environments` and `Portal.machine_load`: /api/me says only whether each is there. */
  environments?: unknown;
  machineLoad?: unknown;
};

/**
 * `RestartPanel(portal)` over the hub's agent calls: a call while nothing is connected is the
 * panel's ConnectionError, as `hub.backend` raises it in Python.
 */
export function restartPanel(store: Store, hub: Pick<OwnerHub, "connected" | "backend">, ops: PanelPortal["ops"], clock?: PanelClock) {
  const call = async (method: "restart_work" | "restart_thread" | "gateway_handoff", ...args: unknown[]) => {
    try {
      return await hub.backend(method, ...args);
    } catch (error) {
      if (error instanceof LinkConnectionError) throw new PyError("ConnectionError", error.message);
      throw error;
    }
  };
  const portal: PanelPortal = {
    store,
    hub: {
      get connected() {
        return hub.connected;
      },
      backend: { restart_work: () => call("restart_work"), restart_thread: (row, resume) => call("restart_thread", row, resume), gateway_handoff: () => call("gateway_handoff") },
    },
    ops,
  };
  return new RestartPanel(portal, clock);
}

/** `body.get(...)`: JSON that isn't an object is an AttributeError in Python, a 500. */
function object(body: unknown) {
  if (!isDict(body)) throw new TypeError("body is not an object");
  return body;
}

/** `str(value or "")` */
const text = (value: unknown) => (pyTruthy(value) ? pyStr(value) : "");

export function ownerRoutes(store: Store, origin: Origin, state: OwnerState): Record<string, Handler> {
  const { hub, backends, panel, shown, chatRefs = null, inspector = null, prs = null } = state;
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const require = (request: Request) => requireLogin(store, request, cookie);

  /** `_reset_backend_readers` */
  function resetReaders() {
    inspector?.reset?.();
    prs?.invalidateHome?.();
  }

  /** `_backends` */
  function picker() {
    if (backends === null) throw httpError(404, "this portal has one backend");
    return backends;
  }

  return {
    "GET /api/me": async (request) => {
      // `_signed_in`: no 401 here, only the flag.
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
      const body = await readJson(request);
      const link = picker();
      let answer;
      try {
        answer = await link.setActiveBackend(text(pyGet(object(body), "backend")));
      } catch (error) {
        // The link refuses with the peer's ValueError; the guard answers Python's ValueError.
        if (error instanceof ValueError) throw new PyValueError(error.message);
        throw error;
      }
      shown.clear();
      chatRefs?.clear();
      resetReaders();
      return json(answer);
    },
    "GET /api/gateway/restart": (request) => restart(request, false),
    "POST /api/gateway/restart": (request) => restart(request, true),
    "POST /api/profile": async (request) => {
      require(request);
      const body = await readJson(request);
      let profile;
      try {
        profile = await hub.backend("use_profile", text(pyGet(object(body), "profile")));
      } catch (error) {
        if (error instanceof PyValueError) throw httpError(400, error.message);
        throw error;
      }
      const name = pyItem(profile, "profile");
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
    try {
      return json(await panel.request(body));
    } catch (error) {
      if (error instanceof PyError && error.type === "ValueError") throw new PyValueError(error.message);
      if (error instanceof PyError && error.type === "ConnectionError") throw new LinkConnectionError(error.message);
      throw error;
    }
  }
}
