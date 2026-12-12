/** Owner identity, gateway restart panel, and profile switching routes. */
import { Me } from "../contracts.ts";
import { RestartAction } from "../contracts/operations.ts";
import { UseProfile } from "../contracts/providers.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import type { Frame, Hub } from "../hub/api.ts";
import { RestartPanel, type PanelClock, type PanelPortal } from "../machine/restart_panel.ts";
import { cookies, json, readBody, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export type OwnerHub = Pick<Hub, "connected" | "inboxes" | "backend"> & { broadcast(frame: Frame): Promise<void> };

export type OwnerState = {
  hub: OwnerHub;
  panel: RestartPanel;
  shown: { clear(): void };
  chatRefs?: { clear(): void } | null;
  inspector?: { reset?(): void } | null;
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
  const { hub, panel, shown, chatRefs = null } = state;
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const require = (request: Request) => requireLogin(store, request, cookie);

  return {
    "GET /api/me": async (request) => {
      const signed = store.login(cookies(request).get(cookie)) !== null;
      return json(Me.parse({
        signed_in: signed, has_passkeys: store.hasCredentials(), connected: hub.connected, origin: origin.origin,
        ...(signed ? { name: store.meta("name", ""), environments: state.environments != null, machine_load: state.machineLoad != null } : {}),
      }));
    },
    "GET /api/gateway/restart": (request) => restart(request, false),
    "POST /api/gateway/restart": (request) => restart(request, true),
    "POST /api/profile": async (request) => {
      require(request);
      const body = await readBody(request, UseProfile, "Pick a profile");
      const profile = await hub.backend("use_profile", body.profile);
      if (!isRecord(profile) || typeof profile.profile !== "string") throw new BadRequestError("invalid profile response");
      const name = profile.profile;
      store.setMeta("profile", name);
      hub.inboxes = null;
      shown.clear();
      chatRefs?.clear();
      await hub.broadcast({ kind: "profile.changed", profile: name });
      return json(profile);
    },
  };

  async function restart(request: Request, post: boolean) {
    require(request);
    const raw = post ? await readJson(request) : null;
    const parsed = raw === null ? null : RestartAction.safeParse(raw);
    if (parsed && !parsed.success) throw new BadRequestError(isRecord(raw) ? "This restart action is no longer available" : "Invalid action");
    return json(await panel.request(parsed ? parsed.data : null));
  }
}
