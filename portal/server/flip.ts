/**
 * The flip: Bun owns the agent's link. The agent dials this server's loopback `/gateway`
 * (hub/link.ts), the Bun Hub sits behind it, and the routes that need hub state answer here: the
 * chat list and opening a chat, the group routes, and the whole loopback API. What `serve.py` and
 * `Portal.gateway_changed` wire up in Python, for the pieces ported so far.
 *
 * front-main.ts turns this on only when its route table marks the loopback `/gateway` native
 * (`parity/flip.ts` writes such a table), so the default table changes nothing.
 */
import { loadProfileConfig } from "../../agent/src/config/index.ts";
import { isPostgresUrl, readOnlyDatabase, type AppDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { readThreadPage, readThreadStatus } from "../../agent/src/transports/thread-page.ts";
import type { SessionRow } from "../../agent/src/db/schemas.ts";
import { LinkConnectionError } from "../../agent/src/transports/portal-peer.ts";
import type { Server } from "bun";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Pusher, Vapid } from "./auth/push.ts";
import { chatRefsForHub, type ChatRefs } from "./chat-refs.ts";
import type { Frame, Hub as HubApi } from "./hub/api.ts";
import { Hub, NEEDS_YOU, WORKING } from "./hub/hub.ts";
import { GatewayLink, type GatewaySocket } from "./hub/link.ts";
import { Offline } from "./overview/offline.ts";
import { GroupInspector, previewHostsFor } from "./overview/overview.ts";
import { PyValueError } from "./pyjson.ts";
import { PyTimeoutError, keepClose, portalOrigin, requireLogin, type Handler } from "./reply.ts";
import { groupHandlers, groupRoutes } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import { messageRoutes } from "./routes/messages.ts";
import { ShownFiles, fileRoutes, sessionWriteRoutes, sessionsRoutes } from "./routes/sessions.ts";
import { changesRoutes } from "./routes/changes.ts";
import { Sockets, loginRoutes, socketRoutes } from "./routes/ws.ts";
import { miscRoutes } from "./routes/misc.ts";
import { MachineLoad } from "./machine/machine_load.ts";
import { MachineOps } from "./machine/machine_ops.ts";
import { ownerRoutes, restartPanel } from "./routes/owner.ts";
import { Voice } from "./voice/voice.ts";
import type { Store } from "./store/store.ts";

export type FlipConfig = {
  data: string; origin: string; code: string; contact: string; home?: string | null; githubUser?: string | null;
  /** The command that runs the agent here (`hermes`), and what it calls itself (`agent`), as serve.py reads them. */
  hermes?: unknown[] | null; agent?: string | null;
};
export type FlipOptions = {
  clock?: () => number; callTimeoutMs?: number; onStale?: () => void;
  /** The environments panel front-main builds, if the config names one (/api/me only says whether it's there). */
  environments?: unknown;
};

/** Python's `Portal.gateway_changed` and `_reset_backend_readers`. */
function gatewayChanged(hub: Hub, store: Store, inspector: GroupInspector, ops: MachineOps, shown: ShownFiles, chatRefs: ChatRefs) {
  return async (connected: boolean) => {
    shown.clear();
    chatRefs.clear();
    inspector.reset();
    // The machine panel rereads the agent's version when one dials in (`ops.gateway_changed`).
    void ops.gatewayChanged(connected)?.catch((error) => console.warn("portal: reading the agent version failed:", error));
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
      try {
        await chatRefs.migrate(store);
      } catch (error) {
        console.warn("portal: migrating stored chat refs failed:", error);
      }
      const before = hub.turnEpoch;
      try {
        const turns = await hub.backend("active_turns");
        if (Array.isArray(turns)) await hub.reconcileTurns(turns, before);
      } catch (error) {
        if (!(error instanceof PyValueError && error.message === "no such call: active_turns")) {
          console.warn("portal: syncing active turns failed:", error);
        }
      }
      await hub.broadcast({ kind: "hub.connected", hermes: hub.hermesBuild });
      return;
    }
    hub.connected = false;
    hub.invalidateModels();
    hub.running.clear();
    hub.turnSessions.clear();
    hub.commandTurns.clear();
    hub.startedIn.clear();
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
  // The Bun gateway stores its profiles together in state.db. Use the same projection
  // with a read-only connection, and keep the offline reader's portal-only restriction.
  async function offlineRead(session: string, read: (db: SessionStore, row: SessionRow) => Promise<unknown>) {
    let db: AppDatabase | undefined;
    try {
      const root = activeHome();
      const path = loadProfileConfig(root).database?.url ?? join(root, "state.db");
      if (isPostgresUrl(path)) throw new LinkConnectionError("Offline paging requires a local SQLite store");
      db = readOnlyDatabase(path);
      const sessions = new SessionStore(db);
      const row = await sessions.getSession(session);
      if (!row || row.source !== "portal" || (row.profile_name ?? "default") !== store.meta("profile", "default")) return null;
      return await read(sessions, row);
    } catch (error) {
      if (error instanceof LinkConnectionError) throw error;
      throw new LinkConnectionError("Paged offline history is unavailable for this store");
    } finally {
      await db?.close();
    }
  }
  link.offline = {
    thread_page: (session, before, since) => offlineRead(String(session), async (db, row) => {
      const live = await db.liveSession(row);
      const target = live ?? row;
      const page = await readThreadPage(db, target, before === null ? null : Number(before), since === null ? null : Number(since));
      return target.id !== row.id ? { ...page, moved_to: target.id } : page;
    }),
    thread_status: (session, last, tools) => offlineRead(String(session), async (db, row) => {
      const live = await db.liveSession(row);
      return readThreadStatus(db, live ?? row, Number(last), Number(tools));
    }),
    chat_of: (session) => offline.chatOf(session),
    chats_of: (sessions) => offline.chatsOf(sessions),
    title_of: (session) => offline.titleOf(session),
    session_of: (chat) => offline.sessionOf(chat, String(store.meta("profile", "default"))),
    sessions_of: (chats) => offline.sessionsOf(chats, String(store.meta("profile", "default"))),
    search_sessions: (text) => offline.searchSessions(text),
  };
  const inspector = new GroupInspector(activeHome, { previewHosts: previewHostsFor(config.origin), ownHosts: [origin.hostname], clock: options.clock });
  const load = new MachineLoad();
  const clock = options.clock ?? (() => Date.now() / 1000);
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  // hub.ts keeps titles as whatever the backend gave (api.ts says string); the routes only read them.
  const api = hub as unknown as HubApi;
  const chatRefs = chatRefsForHub(api);
  const groups = groupHandlers({ store, hub: api, inspector, chatRefs, readOnly: false, clock });
  // The files each chat's transcript shows (`Portal.shown`), shared by opening a chat and /api/file.
  const shown = new ShownFiles(clock);
  const sockets = new Sockets(api);
  // This machine's agent, looked after from here: its version, gateway restarts, updates (serve.py MachineOps).
  const ops = new MachineOps(config.data, home, config.hermes ?? null, api, { agentName: config.agent ?? null });
  void ops.refresh().catch((error) => console.warn("portal: reading the agent version failed:", error));
  const panel = restartPanel(store, api, ops);
  // The restart watchdog runs for the server's life (Python's cleanup_ctx).
  panel.lifecycle();
  link.onChange = gatewayChanged(hub, store, inspector, ops, shown, chatRefs);

  /** The calls the pass-through routes make, now over the link instead of the tap. */
  const agent = {
    call: (method: string, ...args: unknown[]) => link.call(method, ...args),
    get online() {
      return link.connected;
    },
  };

  /** The public routes that need hub state. */
  const routes: Record<string, Handler> = {
    ...sessionsRoutes(store, origin, hub, shown, { inspector, chatRefs }),
    ...fileRoutes(store, origin, hub, shown),
    ...changesRoutes(store, origin, api),
    // Signing out and removing a passkey close the sockets of the logins they end; /ws fills the list.
    ...loginRoutes(store, origin, sockets),
    ...ownerRoutes(store, origin, { hub: api, backends: link, panel, shown, chatRefs, inspector, environments: options.environments ?? null, machineLoad: load.available ? load : null }),
    ...socketRoutes(store, origin, api, sockets),
    ...sessionWriteRoutes(store, origin, api),
    ...messageRoutes(store, origin, api),
    ...miscRoutes(store, origin, api, { prs: null, machineLoad: load.available ? load : null, voice: new Voice(store, join(config.data, "voice")), setThreadMeta: groups.setThreadMeta }),
    ...groupRoutes(groups, (request) => requireLogin(store, request, cookie)),
  };

  /** The loopback listener: the whole loopback API, `/gateway` included. */
  function serveLocal(port: number) {
    const token = readFileSync(join(config.data, "local-token"), "utf8").trim();
    let server: Server<GatewaySocket> | undefined;
    const gateway: Handler = (request) => link.handle(request, server!) as Response;
    const app = localApp(token, { store, hub: api, groups, chatRefs, gateway });
    server = Bun.serve<GatewaySocket>({ hostname: "127.0.0.1", port, fetch: async (request) => keepClose(request, await app(request)), websocket: link.websocket });
    return server;
  }

  return { hub, link, agent, routes, serveLocal, shown, sockets };
}
