/**
 * Portal server assembly: wires one Store, the Hub, the agent WebSocket link,
 * all public HTTP/WS routes, and the loopback control API.
 */
import type { Server } from "bun";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getProfileHome } from "../../agent/src/config/index.ts";
import type { SessionRow } from "../../agent/src/db/schemas.ts";
import type { SessionStore } from "../../agent/src/db/sessions.ts";
import { LinkConnectionError } from "../../shared/portal-peer.ts";
import { readThreadPage, readThreadStatus } from "../../agent/src/transports/thread-page.ts";
import { PhoneAlerts } from "./alerts.ts";
import { Pusher, Vapid } from "./auth/push.ts";
import { chatRefsForHub, type ChatRefs } from "./chat-refs.ts";
import { BadRequestError, GatewayTimeoutError } from "./errors.ts";
import type { Frame, Hub as HubApi } from "./hub/api.ts";
import { Hub, NEEDS_YOU, WORKING } from "./hub/hub.ts";
import { GatewayLink, type GatewaySocket } from "./hub/link.ts";
import { LocationTracker, locationRoutes } from "./location.ts";
import { Ceremonies, loginRoutes as authLoginRoutes } from "./login.ts";
import { Environments } from "./machine/environments.ts";
import { MachineLoad } from "./machine/machine_load.ts";
import { MachineOps } from "./machine/machine_ops.ts";
import { ReleaseUpdate } from "./machine/release_update.ts";
import { Offline } from "./overview/offline.ts";
import { GroupInspector, previewHostsFor } from "./overview/overview.ts";
import { keepClose, portal, portalOrigin, requireLogin, type Handler } from "./reply.ts";
import { accountRoutes } from "./routes/account.ts";
import { agentRoutes } from "./routes/agent.ts";
import { groupHandlers, groupRoutes } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { messageRoutes } from "./routes/messages.ts";
import { miscRoutes } from "./routes/misc.ts";
import { ownerRoutes, restartPanel } from "./routes/owner.ts";
import { providersRoutes } from "./routes/providers.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { servicesRoutes } from "./routes/services.ts";
import { ShownFiles, fileRoutes, sessionWriteRoutes, sessionsRoutes } from "./routes/sessions.ts";
import { signupRoutes } from "./routes/signup.ts";
import { staticRoutes } from "./routes/static.ts";
import { voiceRoutes } from "./routes/voice.ts";
import { Sockets, loginRoutes as wsLoginRoutes, socketRoutes } from "./routes/ws.ts";
import { StateDbPool } from "./state-db.ts";
import type { Store } from "./store/store.ts";
import { Dictation } from "./voice/dictation.ts";
import { Voice } from "./voice/voice.ts";
import { WakeAlarm, wakeRoutes } from "./wake.ts";

export type PortalConfig = {
  data: string;
  origin: string;
  contact?: string;
  home?: string | null;
  webRoot?: string | null;
  environmentsCommand?: string | null;
  environmentsStopCommand?: string | null;
  hexCommand?: string | string[] | null;
  hermes?: unknown[] | null;
  agent?: string | null;
};

export type PortalOptions = {
  clock?: () => number;
  callTimeoutMs?: number;
};

function gatewayChanged(hub: Hub, store: Store, stateDb: StateDbPool, inspector: GroupInspector, ops: MachineOps, shown: ShownFiles, chatRefs: ChatRefs) {
  return async (connected: boolean) => {
    shown.clear();
    chatRefs.clear();
    inspector.reset();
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
        await chatRefs.migrate(await stateDb.portalState());
      } catch (error) {
        console.warn("portal: migrating stored chat refs failed:", error);
      }
      const before = hub.turnEpoch;
      try {
        const turns = await hub.backend("active_turns");
        if (Array.isArray(turns)) await hub.reconcileTurns(turns, before);
      } catch (error) {
        if (!(error instanceof BadRequestError && error.message === "no such call: active_turns")) {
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

export function createPortal(config: PortalConfig, store: Store, options: PortalOptions = {}) {
  const origin = portalOrigin(config.origin);
  const home = config.home || dirname(config.data);
  const clock = options.clock ?? (() => Date.now() / 1000);
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";

  const pusher = new Pusher(undefined, store, new Vapid(join(config.data, "vapid.pem"), config.contact ?? ""));
  const phoneAlerts = new PhoneAlerts(clock);
  const hub = new Hub(async () => null, {
    alert: (session, title, text) => {
      phoneAlerts.send(session, title, text);
      void pusher.notify(title, text, session).catch((error) => console.warn("portal: background push task failed:", error));
    },
  });

  const link = new GatewayLink({
    defaultHome: home,
    callTimeoutMs: options.callTimeoutMs,
    timedOut: (method) => new GatewayTimeoutError(`${method} timed out`),
  });
  link.serve(hub);

  const activeHome = () => link.activeHome ?? home;
  const stateDb = new StateDbPool(activeHome, { clock, portalDb: store.db });
  const offline = new Offline(stateDb);

  async function offlineRead(session: string, read: (db: SessionStore, row: SessionRow) => Promise<unknown>) {
    try {
      const sessions = await stateDb.sessions();
      const row = await sessions.getSession(session);
      if (!row || row.source !== "portal" || (row.profile_name ?? "default") !== store.meta("profile", "default")) return null;
      return await read(sessions, row);
    } catch (error) {
      if (error instanceof LinkConnectionError) throw error;
      throw new LinkConnectionError("Paged offline history is unavailable for this store");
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
    search_sessions: (text) => offline.searchSessions(text, String(store.meta("profile", "default"))),
  };

  const environments = config.environmentsCommand
    ? new Environments(config.environmentsCommand, { stopCommand: config.environmentsStopCommand ?? null })
    : null;
  const inspector = new GroupInspector(stateDb, { previewHosts: previewHostsFor(config.origin), ownHosts: [origin.hostname], clock });
  const load = new MachineLoad();
  const api = hub as unknown as HubApi;
  const chatRefs = chatRefsForHub(api);
  const groups = groupHandlers({ store, stateDb, hub: api, inspector, chatRefs, readOnly: false, clock });
  const shown = new ShownFiles(clock, () => {
    const profile = String(store.meta("profile", "default") || "default");
    return join(getProfileHome(profile, activeHome()), "attachments");
  });
  const sockets = new Sockets(api);
  const location = new LocationTracker(store, api, clock);
  const wake = new WakeAlarm(store, clock);
  const ops = new MachineOps(config.data, home, config.hermes ?? null, api, { agentName: config.agent ?? null });
  void ops.refresh().catch((error) => console.warn("portal: reading the agent version failed:", error));
  const panel = restartPanel(store, api, ops);
  panel.lifecycle();
  link.onChange = gatewayChanged(hub, store, stateDb, inspector, ops, shown, chatRefs);

  const agent = {
    call: (method: string, ...args: unknown[]) => link.call(method, ...args),
    get online() {
      return link.connected;
    },
  };
  const ceremonies = new Ceremonies(clock);
  const dictation = new Dictation(store, { command: config.hexCommand });

  const routes: Record<string, Handler> = {
    ...authLoginRoutes(store.db, config.origin, clock, ceremonies),
    ...signupRoutes(store, origin, ceremonies),
    ...accountRoutes(store, origin, {
      data: config.data,
      stateDb,
    }),
    ...secretsRoutes(store, origin, api),
    ...voiceRoutes(store, origin, config.data, agent, dictation),
    ...agentRoutes(store, origin, agent.call),
    ...mcpRoutes(store, origin, api),
    ...providersRoutes(store, origin, api),
    ...servicesRoutes(store, origin, {
      environments,
      releaseUpdate: new ReleaseUpdate(),
      call: agent.call,
      offline,
    }),
    ...sessionsRoutes(store, origin, hub, shown, { stateDb, inspector, chatRefs }),
    ...fileRoutes(store, origin, hub, shown),
    ...wsLoginRoutes(store, origin, sockets),
    ...locationRoutes(store, origin, location),
    ...wakeRoutes(store, origin, wake, phoneAlerts),
    ...ownerRoutes(store, origin, {
      hub: api,
      panel,
      shown,
      chatRefs,
      inspector,
      environments,
      machineLoad: load.available ? load : null,
    }),
    ...socketRoutes(store, origin, api, sockets),
    ...sessionWriteRoutes(store, origin, api),
    ...messageRoutes(store, origin, api),
    ...miscRoutes(store, origin, api, {
      machineLoad: load.available ? load : null,
      voice: new Voice(store, join(config.data, "voice")),
      setThreadMeta: groups.setThreadMeta,
    }),
    ...groupRoutes(groups, (request) => requireLogin(store, request, cookie)),
    ...staticRoutes({
      webRoot: config.webRoot ?? fileURLToPath(new URL("../web-dist", import.meta.url)),
    }),
  };

  const handler = portal(origin, routes);

  function serveLocal(port: number) {
    const token = readFileSync(join(config.data, "local-token"), "utf8").trim();
    let server: Server<GatewaySocket> | undefined;
    const gateway: Handler = (request) => link.handle(request, server!) as Response;
    const app = localApp(token, { store, stateDb, hub: api, groups, chatRefs, gateway, location, wake });
    server = Bun.serve<GatewaySocket>({
      hostname: "127.0.0.1",
      port,
      fetch: async (request) => keepClose(request, await app(request)),
      websocket: link.websocket,
    });
    return server;
  }

  return {
    hub,
    link,
    agent,
    dictation,
    routes,
    handler,
    serveLocal,
    shown,
    sockets,
    stateDb,
    close: () => {
      void dictation.close();
      stateDb.close();
    },
  };
}
