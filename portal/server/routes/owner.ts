/** Owner identity and gateway restart panel. */
import { teamWorkspaceEnabled } from "../../../agent/src/state.ts";
import { Me } from "../contracts.ts";
import { RestartAction } from "../contracts/operations.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { RestartPanel, type PanelClock, type PanelPortal } from "../machine/restart_panel.ts";
import { cookies, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";

export type OwnerHub = Pick<Hub, "connected" | "backend">;

export type OwnerState = {
  stateDb: StateDbPool;
  hub: OwnerHub;
  panel: RestartPanel;
  environments?: unknown;
  machineLoad?: unknown;
};

export function restartPanel(store: Store, hub: OwnerHub, ops: PanelPortal["ops"], clock?: PanelClock) {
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
  const { hub, panel } = state;
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const require = (request: Request) => requireLogin(store, request, cookie);

  return {
    "GET /api/me": async (request) => {
      const credential = store.login(cookies(request).get(cookie));
      const account = credential && store.account(credential);
      const owner = account?.role === "owner";
      const team = account && await teamWorkspaceEnabled(await state.stateDb.sessions());
      return json(Me.parse({
        signed_in: !!account, has_passkeys: store.hasCredentials(), connected: hub.connected, origin: origin.origin,
        ...(account ? {
          ...account,
          ...(team ? { team_workspace: true, attachments: !owner && hub.connected &&
            await hub.backend("member_team_workspace", account.account_id).catch(() => false) === true } : {}),
          publish_default: await (await state.stateDb.sessions()).getKv(`portal:publish-default:${account.account_id}`) === "1",
          environments: owner && state.environments != null,
          machine_load: owner && state.machineLoad != null,
        } : {}),
      }));
    },
    "GET /api/gateway/restart": (request) => restart(request, false),
    "POST /api/gateway/restart": (request) => restart(request, true),
  };

  async function restart(request: Request, post: boolean) {
    require(request);
    const raw = post ? await readJson(request) : null;
    const parsed = raw === null ? null : RestartAction.safeParse(raw);
    if (parsed && !parsed.success) throw new BadRequestError(isRecord(raw) ? "This restart action is no longer available" : "Invalid action");
    return json(await panel.request(parsed ? parsed.data : null));
  }
}
