/**
 * The flip: Bun owns the agent's link. The agent dials this server's loopback `/gateway`
 * (hub/link.ts), the Bun Hub sits behind it, and the routes that need hub state answer here: the
 * chat list and opening a chat, the group routes, and the whole loopback API. What `serve.py` and
 * `Portal.gateway_changed` wire up in Python, for the pieces ported so far.
 *
 * front-main.ts turns this on only when its route table marks the loopback `/gateway` native
 * (`parity/flip.ts` writes such a table), so the default table changes nothing.
 */
import type { Server } from "bun";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Pusher, Vapid } from "./auth/push.ts";
import type { Frame, Hub as HubApi } from "./hub/api.ts";
import { Hub, NEEDS_YOU, WORKING } from "./hub/hub.ts";
import { GatewayLink, type GatewaySocket } from "./hub/link.ts";
import { Offline } from "./overview/offline.ts";
import { GroupInspector, previewHostsFor } from "./overview/overview.ts";
import { PyTimeoutError, portalOrigin, requireLogin, type Handler } from "./reply.ts";
import { groupHandlers, groupRoutes } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import { messageRoutes } from "./routes/messages.ts";
import { ShownFiles, sessionWriteRoutes, sessionsRoutes } from "./routes/sessions.ts";
import type { Store } from "./store/store.ts";

export type FlipConfig = { data: string; origin: string; code: string; contact: string; home?: string | null };
export type FlipOptions = { clock?: () => number; callTimeoutMs?: number; onStale?: () => void };

/** Python's `Portal.gateway_changed`, without the machine panel (not ported yet). */
function gatewayChanged(hub: Hub, store: Store, inspector: GroupInspector) {
  return async (connected: boolean) => {
    inspector.reset();
    if (connected) {
      const saved = store.meta("profile", null);
      if (saved) {
        try {
          await hub.backend("use_profile", saved);
        } catch (error) {
          console.warn(`portal: can't show saved profile ${String(saved)}; showing the default`, error);
        }
      }
      hub.invalidateModels();
      hub.connected = true;
      await hub.broadcast({ kind: "hub.connected", hermes: hub.hermesBuild });
      return;
    }
    hub.connected = false;
    hub.invalidateModels();
    hub.running.clear();
    hub.turnSessions.clear();
    hub.commandTurns.clear();
    hub.progress.clear();
    hub.queued.clear();
    hub.requests.clear();
    for (const [session, status] of [...hub.status]) {
      if (status !== WORKING && status !== NEEDS_YOU) continue;
      hub.status.delete(session);
      await hub.broadcast({ kind: "status", session, status: null, unread: false } as unknown as Frame);
    }
    await hub.broadcast({ kind: "hub.disconnected" });
  };
}

export function flip(config: FlipConfig, store: Store, options: FlipOptions = {}) {
  const origin = portalOrigin(config.origin);
  const home = config.home || dirname(config.data);
  const pusher = new Pusher(undefined, store, new Vapid(join(config.data, "vapid.pem"), config.contact));
  const hub = new Hub(async () => null, {
    alert: (session, title, text) => void pusher.notify(title, text, session).catch((error) => console.warn("portal: background push task failed:", error)),
  });
  hub.signOffOn = store.meta("signoff", "on") !== "off";
  // A call the agent never answers: aiohttp's empty 504, as the tap answers it.
  const link = new GatewayLink(config.code, { store, defaultHome: home, callTimeoutMs: options.callTimeoutMs, onStale: options.onStale, timedOut: (method) => new PyTimeoutError(`${method} timed out`) });
  link.serve(hub);
  const activeHome = () => link.activeHome ?? home;
  const offline = new Offline(activeHome);
  link.offline = {
    thread: (session) => offline.thread(session),
    chat_of: (session) => offline.chatOf(session),
    title_of: (session) => offline.titleOf(session),
    search_sessions: (text) => offline.searchSessions(text),
  };
  const inspector = new GroupInspector(activeHome, { previewHosts: previewHostsFor(config.origin), ownHosts: [origin.hostname], clock: options.clock });
  link.onChange = gatewayChanged(hub, store, inspector);
  const clock = options.clock ?? (() => Date.now() / 1000);
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  // hub.ts keeps titles as whatever the backend gave (api.ts says string); the routes only read them.
  const api = hub as unknown as HubApi;
  const groups = groupHandlers({ store, hub: api, inspector, readOnly: false, clock });

  /** The calls the pass-through routes make, now over the link instead of the tap. */
  const agent = {
    call: (method: string, ...args: unknown[]) => link.call(method, ...args),
    get online() {
      return link.connected;
    },
  };

  /** The public routes that need hub state. */
  const routes: Record<string, Handler> = {
    ...sessionsRoutes(store, origin, hub, new ShownFiles(clock), { inspector }),
    // PR tracking needs `gh` (serve.py skips it without one); not ported into the flip yet.
    ...sessionWriteRoutes(store, origin, api, { prs: null }),
    ...messageRoutes(store, origin, api),
    ...groupRoutes(groups, (request) => requireLogin(store, request, cookie)),
  };

  /** The loopback listener: the whole loopback API, `/gateway` included. */
  function serveLocal(port: number) {
    const token = readFileSync(join(config.data, "local-token"), "utf8").trim();
    let server: Server<GatewaySocket> | undefined;
    const gateway: Handler = (request) => link.handle(request, server!) as Response;
    const app = localApp(token, { store, hub: api, groups, gateway });
    server = Bun.serve<GatewaySocket>({ hostname: "127.0.0.1", port, fetch: (request) => app(request), websocket: link.websocket });
    return server;
  }

  return { hub, link, agent, routes, serveLocal };
}
