/**
 * The gateway's end of the Nako Portal link (`dashboard/portal/link.py` in nako-portal).
 *
 * The portal server listens on loopback at `<local-url>/gateway`; this dials in with the
 * server's local token and answers the hub's backend calls over one WebSocket, while telling
 * the hub what happens in portal threads. Frames are JSON: a call is `{id, call, args}`, its
 * answer `{id, result}` or `{id, error, type}` where `type` is "value", "connection" or "other".
 */
import { readThreadPage, readThreadStatus } from "../../../../agent/src/transcript/thread-page.ts";
export { projectThread } from "../../../../agent/src/transcript/thread-page.ts";
import { randomUUID } from "node:crypto";
import { contextWindowFor } from "../../../../agent/src/providers/registry.ts";
import { readBuildInfo } from "../../../../agent/src/build-info.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { SessionRow } from "../../../../agent/src/db/schemas.ts";
import { UNTITLED } from "../../../../agent/src/db/sessions.ts";
import type { MessageSender } from "../../../../agent/src/db/sessions.ts";
import type { GatewayState } from "../handover.ts";
import type { ActiveTurnSnapshot, InboundFile, NakoRuntime, RuntimeEvent, TurnSink } from "../runtime.ts";
import type { DesktopStatus } from "../desktops/manager.ts";
import { DocNotFoundError, listCachedDocs, readCachedDocContent, resolveCachedDocAsset, searchCachedDocs } from "../../../../agent/src/docs-view.ts";
import { startTally } from "../../../../agent/src/trace.ts";
import { groupBy, phasesOf, timedTurns, turnSteps } from "../../../../agent/src/trace-report.ts";

import { LinkConnectionError, Peer, ValueError } from "../../../protocol/portal-peer.ts";
import type { ModuleHost } from "../modules/host.ts";
export { CALL_TIMEOUT_MS, LinkConnectionError, Peer, ValueError } from "../../../protocol/portal-peer.ts";
import type { BackendMethod, HubCall, HubCallArgs } from "../../../protocol/rpc.ts";
export { BACKEND_ASYNC, BACKEND_SYNC, HUB_CALLS, type BackendMethod, type HubCall } from "../../../protocol/rpc.ts";
export const HOME_CHANNEL = "inbox";
export const NEW_THREAD = "new";
export const CHANNELS: Record<string, string> = { inbox: "Notifications" };

/** A filter value from the portal: a non-empty string, else none. */
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
/** A filter that takes one value or several: the non-empty strings given. */
const strs = (v: unknown) => (Array.isArray(v) ? v : [v]).map(str).filter((x): x is string => x !== null);

/** Turns sent per page of timings. */
const TIMINGS_PAGE = 50;

type Method = (...args: never[]) => unknown;

/** Bun's client takes headers; the DOM lib's constructor type doesn't know that. */
export const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

export type PortalLinkOptions = {
  /** The portal server's data dir: holds `local-url`, `local-token` and `server.json`. */
  portalDir?: string;
  /** The loopback base URL (`http://127.0.0.1:<port+1>`); read from `<portalDir>/local-url` by default. */
  localUrl?: string;
  token?: string;
  /** The server's code; read from `<portalDir>/server.json`, else "auto". */
  code?: string;
  version?: string;
  build?: string;
  gatewayState?: () => GatewayState;
  activeTurns?: () => ActiveTurnSnapshot[] | Promise<ActiveTurnSnapshot[]>;
  handoff?: () => Promise<GatewayState>;
  modules?: ModuleHost;
  retryMs?: number;
  maxRetryMs?: number;
  callTimeoutMs?: number;
};

export type PortalFile = { filename: string; content_type?: string; data: string };

function memberThread(row: SessionRow) {
  return row.source === "portal" && row.user_id === "member" && !!row.chat_id
    && row.chat_id !== HOME_CHANNEL && !row.hidden && row.ended_at === null;
}

function readTrimmed(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").trim() || null : null;
}

function readServerCode(portalDir: string): string | null {
  const path = join(portalDir, "server.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = z.object({ code: z.string() }).safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data.code : null;
  } catch {
    return null;
  }
}

export function portalTarget(portalDir: string, home: string, booted: { version: string; build: string }, options: PortalLinkOptions = {}) {
  const base = options.localUrl ?? readTrimmed(join(portalDir, "local-url"));
  const token = options.token ?? readTrimmed(join(portalDir, "local-token"));
  if (!base || !token) return null;
  const url = new URL("/gateway", base.replace(/^http/, "ws"));
  url.searchParams.set("code", options.code ?? readServerCode(portalDir) ?? "auto");
  url.searchParams.set("backend", "bun");
  url.searchParams.set("home", home);
  url.searchParams.set("hermes_version", options.version ?? booted.version);
  url.searchParams.set("hermes_build", options.build ?? booted.build);
  return { url: url.toString(), token };
}

/** Turns a link error into a refusal the portal shows as-is. */
async function refusing<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ValueError) throw error;
    throw new ValueError(error instanceof Error ? error.message : String(error));
  }
}

/** A query value the portal passed through, or null when it was missing or blank. */
function queryValue(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

const ModuleChangeSchema = z.object({ enabled: z.boolean().optional(), settings: z.record(z.string(), z.unknown()).optional() });

function unsupported(what: string): () => never {
  return () => {
    throw new ValueError(`${what} isn't available in nako-bun yet`);
  };
}

/** Dials the portal server, answers its backend calls, and tells its hub what portal threads do. */
export class PortalLink {
  readonly runtime: NakoRuntime;
  readonly #options: PortalLinkOptions;
  readonly #portalDir: string;
  #ws: WebSocket | null = null;
  #peer: Peer | null = null;
  #running = false;
  #attempt = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #snoozeTimer: ReturnType<typeof setTimeout> | null = null;
  #connectedWaiters: Array<() => void> = [];
  readonly #chatQueues = new Map<string, Promise<unknown>>();
  #unsubscribe: (() => void) | null = null;
  readonly #booted = readBuildInfo();
  #queued: string | null = null;
  #relay: { hub: (method: string, args: unknown[]) => Promise<unknown>; backend: (method: string, args: unknown[]) => Promise<unknown> } | null = null;

  get relay() {
    return this.#relay;
  }

  gatewayChanged(state: GatewayState): void {
    if (this.connected) this.tell("release_queued", state);
  }

  queueRelease(version: string | null): void {
    if (!version || version === (this.#options.version ?? this.#booted.version)) return;
    this.#queued = version;
    if (this.connected) this.tell("release_queued", version);
  }

  constructor(runtime: NakoRuntime, options: PortalLinkOptions = {}) {
    this.runtime = runtime;
    this.#options = options;
    this.#portalDir = options.portalDir ?? join(runtime.profileHome("default"), "nako-portal");
  }

  get connected(): boolean {
    return this.#peer !== null;
  }

  /** Where this link dials, with the token it sends, or null while the portal isn't set up. */
  target(): { url: string; token: string } | null {
    return portalTarget(this.#portalDir, this.runtime.profileHome("default"), this.#options.gatewayState?.() ?? this.#booted, this.#options);
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#unsubscribe = this.runtime.on((event: RuntimeEvent) => this.tell(event));
    this.#dial();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    if (this.#snoozeTimer) clearTimeout(this.#snoozeTimer);
    this.#snoozeTimer = null;
    const ws = this.#ws;
    this.#drop();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      const closed = new Promise<void>((done) => ws.addEventListener("close", () => done(), { once: true }));
      ws.close();
      await Promise.race([closed, Bun.sleep(1000)]);
    }
  }

  /**
   * Hands this link over to a newer Nako: what this one tells the hub goes through `relay.hub`,
   * hub calls still arriving here are answered by `relay.backend`, and the link isn't redialed once
   * the portal moves to the newer one. With null it dials its own link again.
   */
  relayTo(relay: PortalLink["relay"]): void {
    this.#relay = relay;
    this.#running = relay === null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    if (relay && this.#snoozeTimer) {
      clearTimeout(this.#snoozeTimer);
      this.#snoozeTimer = null;
    }
    // The open link stays up until the portal closes it for the newer one, so the portal never
    // sees the agent leave and keeps showing this Nako's running turns.
    if (!relay && !this.#ws) this.#dial();
  }

  /** Resolves once the link is up. */
  waitConnected(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((done) => this.#connectedWaiters.push(done));
  }

  #dial(): void {
    if (!this.#running) return;
    const target = this.target();
    if (!target) {
      this.#retry();
      return;
    }
    let ws: WebSocket;
    try {
      ws = new BunWebSocket(target.url, { headers: { Authorization: `Bearer ${target.token}` } });
    } catch {
      this.#retry();
      return;
    }
    this.#ws = ws;
    ws.addEventListener("open", () => {
      if (this.#ws !== ws) return;
      this.#attempt = 0;
      const methods = this.methods();
      // Once a newer Nako took over, it answers the calls that still reach this link.
      const routed = Object.fromEntries(Object.entries(methods).map(([name, method]) =>
        [name, (...args: unknown[]) => this.#relay ? this.#relay.backend(name, args) : (method as (...a: unknown[]) => unknown)(...args)]));
      this.#peer = new Peer(
        (frame) => ws.send(frame),
        routed,
        this.#options.callTimeoutMs,
      );
      if (this.#options.gatewayState) this.gatewayChanged(this.#options.gatewayState());
      if (this.#queued) this.tell("release_queued", this.#queued);
      void this.#syncActiveTurns();
      for (const waiter of this.#connectedWaiters.splice(0)) waiter();
      void this.#openHomeChannels();
      void this.#checkSnoozes();
    });
    ws.addEventListener("message", (event) => {
      if (this.#ws === ws && typeof event.data === "string") this.#peer?.receive(event.data);
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#drop();
      this.#retry();
    });
    ws.addEventListener("error", () => {
      // A close event follows and schedules the retry.
    });
  }

  #drop(): void {
    if (this.#snoozeTimer) clearTimeout(this.#snoozeTimer);
    this.#snoozeTimer = null;
    this.#peer?.close();
    this.#peer = null;
    this.#ws = null;
  }

  async #checkSnoozes(): Promise<void> {
    if (this.#snoozeTimer) {
      clearTimeout(this.#snoozeTimer);
      this.#snoozeTimer = null;
    }
    if (!this.connected || this.#relay) return;
    try {
      const profile = this.runtime.profile;
      const woken = await this.runtime.store.wakeDueSnoozes(Date.now() / 1000, profile);
      if (woken.length) {
        const titles = await this.runtime.store.displayTitles(woken);
        for (const row of woken) {
          this.tell("snooze_woke", row.id, titles.get(row.id)!);
        }
      }
      const next = await this.runtime.store.nextSnoozeAt(profile);
      if (next !== null && this.connected && !this.#relay) {
        const delayMs = Math.min(Math.max(Math.ceil((next - Date.now() / 1000) * 1000), 250), 30_000);
        this.#snoozeTimer = setTimeout(() => {
          this.#snoozeTimer = null;
          void this.#checkSnoozes();
        }, delayMs);
      }
    } catch (error) {
      console.warn("portal: checking snoozed threads failed:", error);
    }
  }

  #retry(): void {
    if (!this.#running || this.#retryTimer) return;
    const base = this.#options.retryMs ?? 1000;
    const delay = Math.min(base * 2 ** this.#attempt, this.#options.maxRetryMs ?? 30_000);
    this.#attempt += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#dial();
    }, delay);
  }

  async #activeTurns(): Promise<ActiveTurnSnapshot[]> {
    return this.#options.activeTurns ? await this.#options.activeTurns() : this.runtime.activePortalTurns();
  }

  async #syncActiveTurns(): Promise<void> {
    try {
      const active = await this.#activeTurns();
      if (active.length) this.tell("sync_turns", active);
    } catch (error) {
      console.warn("portal: syncing active turns failed:", error);
    }
  }

  async #openHomeChannels(): Promise<void> {
    try {
      for (const profile of this.runtime.profiles()) {
        await this.runtime.ensureChat("portal", HOME_CHANNEL, { title: CHANNELS[HOME_CHANNEL], profile });
      }
    } catch (error) {
      console.error("portal: couldn't open the Notifications thread", error);
    }
  }

  call(method: HubCall | "router_prepare" | "router_commit", ...args: unknown[]): Promise<unknown> {
    if (this.#relay && !this.#peer) return this.#relay.hub(method, args);
    const peer = this.#peer;
    if (!peer) return Promise.reject(new LinkConnectionError("the portal server isn't connected"));
    return peer.call(method, ...args);
  }

  /** Tells the hub something and moves on; nothing waits for the answer. */
  tell<M extends HubCall>(method: M, ...args: HubCallArgs[M]): void {
    this.call(method, ...args).catch((error: unknown) => {
      if (!(error instanceof LinkConnectionError)) console.warn(`portal: telling the hub ${method} failed:`, error);
    });
  }

  /** Hub calls about one chat, one after another, so a reply never lands before its turn starts. */
  #inOrder<M extends HubCall>(chat: string, method: M, ...args: HubCallArgs[M]): Promise<void> {
    const previous = this.#chatQueues.get(chat) ?? Promise.resolve();
    const sent = startTally("portal frame");
    const next = previous.then(() =>
      this.call(method, ...args).finally(sent).then(
        () => undefined,
        (error: unknown) => {
          if (!(error instanceof LinkConnectionError)) console.warn(`portal: hub ${method} failed:`, error);
        },
      ),
    );
    this.#chatQueues.set(chat, next);
    void next.finally(() => {
      if (this.#chatQueues.get(chat) === next) this.#chatQueues.delete(chat);
    });
    return next;
  }

  /** What a turn in a portal thread tells the hub. */
  sinkFor(chat: string): TurnSink {
    let messageId = randomUUID().replaceAll("-", "");
    return {
      started: () => this.#inOrder(chat, "turn_started", chat),
      text: (text) => void this.#inOrder(chat, "outgoing", chat, messageId, text),
      tool: (session, event) => {
        if (event.state === "done" || event.state === "failed") {
          messageId = randomUUID().replaceAll("-", "");
        }
        void this.#inOrder(chat, "tool", session.id, event.callId, event.name, event.context, event.state);
      },
      steered: (_session, event) => void this.#inOrder(chat, "message_steered", chat, event.id ?? "", event.rowId ?? null),
      ask: (_session, request) =>
        this.#inOrder(chat, "ask", chat, { id: request.id, method: request.method, params: request.params, private: request.private ?? {} }),
      finished: (_session, result) => this.#inOrder(chat, "turn_finished", chat, result.outcome),
    };
  }

  /**
   * Posts a message into a portal thread outside a turn (cron, another platform); returns the chat.
   * `profile` is the sender's: `inbox` and `new` open in it, and a session id reaches its thread whatever Portal shows.
   */
  async post(chat: string, text: string, profile = this.runtime.profile): Promise<string> {
    const target = chat || HOME_CHANNEL;
    let session: SessionRow | null;
    if (target === NEW_THREAD) {
      const chatId = randomUUID().replaceAll("-", "").slice(0, 16);
      const title = (text.trim().split("\n")[0] || "new thread").slice(0, 80);
      session = await this.runtime.ensureChat("portal", chatId, { title, profile });
    } else if (target === HOME_CHANNEL) {
      session = await this.runtime.ensureChat("portal", target, { title: CHANNELS[target], profile });
    } else {
      const row = await this.runtime.store.getSession(target);
      if (row) {
        if (row.source !== "portal") throw new ValueError(`Portal thread not found: ${target}`);
        const live = await this.runtime.store.liveSession(row);
        if (!live || live.ended_at !== null) throw new ValueError(`Portal thread not found: ${target}`);
        session = live;
      } else {
        session = await this.runtime.findChat("portal", target, profile);
      }
    }
    if (!session?.chat_id) throw new ValueError(`Portal thread not found: ${target}`);
    await this.runtime.store.appendMessage({ sessionId: session.id, role: "assistant", content: text });
    // Every profile has an inbox, and the hub reads that chat as the shown profile's.
    if (session.chat_id !== HOME_CHANNEL || (session.profile_name ?? "default") === this.runtime.profile) {
      this.tell("outgoing", session.chat_id, randomUUID().replaceAll("-", ""), text);
    }
    this.tell("sessions_changed");
    return session.chat_id;
  }

  /** A session of the profile Portal shows, for what the owner browses there. */
  async #portalSession(id: string): Promise<SessionRow | null> {
    const row = await this.runtime.store.getSession(id);
    return row && (row.profile_name ?? "default") === this.runtime.profile ? row : null;
  }

  async #livePortalSession(id: string): Promise<SessionRow | null> {
    const row = await this.#portalSession(id);
    return row ? this.runtime.store.liveSession(row) : null;
  }

  /** A session addressed by its id, in whichever profile owns it. */
  async #addressedSession(id: string): Promise<SessionRow | null> {
    const row = await this.runtime.store.getSession(id);
    return row ? this.runtime.store.liveSession(row) : null;
  }

  /** The profile that owns a session, or the shown one when there is no such session. */
  async #profileOf(session: string): Promise<string> {
    return (await this.runtime.store.getSession(session))?.profile_name ?? this.runtime.profile;
  }

  /** The profile a portal chat belongs to: the shown one's first, else the one that has it, else the shown one. */
  async #chatProfile(chat: string): Promise<string> {
    if (await this.runtime.findChat("portal", chat, this.runtime.profile)) return this.runtime.profile;
    for (const profile of this.runtime.profiles()) {
      if (await this.runtime.findChat("portal", chat, profile)) return profile;
    }
    return this.runtime.profile;
  }

  async #listRows(rows: readonly SessionRow[]): Promise<Record<string, unknown>[]> {
    const previews = await this.runtime.store.firstMessages(rows);
    return rows.map((r) => ({
      id: r.id,
      chat_id: r.chat_id,
      title: r.title || previews.get(r.id) || UNTITLED,
      preview: previews.get(r.id) ?? "",
      source: r.source,
      started_at: Math.max(r.started_at, r.woke_at ?? 0),
      last_active: r.last_activity_at ?? r.started_at,
      message_count: r.message_count,
      pinned: r.pinned !== 0,
      archived: r.archived !== 0,
      snoozed_until: r.snoozed_until ?? null,
    }));
  }

  async #startTurn(chat: string, text: string, files: InboundFile[], id?: string, sender?: MessageSender, memberProfile?: string): Promise<Record<string, unknown>> {
    const profile = memberProfile ?? await this.#chatProfile(chat);
    const existing = await this.runtime.findChat("portal", chat, profile);
    if (existing?.snoozed_until !== null && existing?.snoozed_until !== undefined) {
      await this.runtime.store.setSnoozedUntil(existing.id, null);
      this.tell("sessions_changed");
      void this.#checkSnoozes();
    }
    const { accepted, done } = await this.runtime.acceptInbound(
      { platform: "portal", chatId: chat, text, id, files, profile, userId: memberProfile ? "member" : "owner", displayName: "you", sender },
      this.sinkFor(chat),
    );
    void done.catch((error: unknown) => console.error(`portal: the turn in ${chat} failed`, error));
    return {
      delivery: accepted.delivery,
      ...(accepted.sessionId ? { session: accepted.sessionId } : {}),
      id: accepted.id,
      timestamp: accepted.timestamp,
      ...(accepted.rowId !== undefined ? { row_id: accepted.rowId } : {}),
      ...(accepted.text !== undefined ? { text: accepted.text } : {}),
    };
  }

  /** The backend the hub calls: every name in BACKEND_SYNC and BACKEND_ASYNC. */
  methods(): Record<BackendMethod, Method> {
    const rt = this.runtime;
    const store = rt.store;
    const db = store.db;

    const methods: Record<BackendMethod, Method> = {
      agent_errors: async (before?: number, includeShell?: boolean) => store.agentErrors(rt.profile, before ?? null, includeShell ?? true),
      // Recent turns of one chat, or of the whole profile, each with where its time went.
      turn_timings: async (session?: string | null, before?: number | null) => {
        const page = await store.listTraces({ profile: rt.profile, sessionId: session || undefined, before: before ?? undefined, limit: TIMINGS_PAGE });
        const turns = timedTurns(page);
        const spans = groupBy(await store.traceSpans(turns.map((t) => t.id)), (s) => s.turn_id);
        const ids = [...new Set(turns.map((t) => t.session_id))];
        const titles = new Map((ids.length ? await db.selectFrom("sessions").select(["id", "title"]).where("id", "in", ids).execute() : []).map((r) => [r.id, r.title]));
        return {
          turns: turns.map((t) => ({ id: t.id, session: t.session_id, title: titles.get(t.session_id) ?? null, source: t.source, at: t.started_at, ms: t.duration_ms,
            model: t.model, rounds: t.rounds, outcome: t.outcome, phases: phasesOf(t, spans.get(t.id) ?? []) })),
          before: page.length === TIMINGS_PAGE ? page.at(-1)!.started_at : null,
        };
      },
      turn_timeline: async (id: number) => {
        const turn = await db.selectFrom("turn_traces").selectAll().where("id", "=", Number(id)).where("profile", "=", rt.profile).executeTakeFirst();
        if (!turn) return null;
        const session = await store.getSession(turn.session_id);
        return { id: Number(turn.id), session: turn.session_id, title: session?.title ?? null, at: Number(turn.started_at), ms: Number(turn.duration_ms),
          model: turn.model, rounds: Number(turn.rounds), outcome: turn.outcome, error: turn.error, steps: turnSteps(await store.traceSpans([Number(turn.id)])) };
      },
      search_sessions: async (query: string) => store.searchPortalSessions(String(query ?? ""), rt.profile),
      sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", profileName: rt.profile, limit: 300 })),
      archived_sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", archived: true, profileName: rt.profile, limit: 300 })),
      snoozed_sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", snoozed: true, profileName: rt.profile, limit: 300 })),
      thread_page: async (session: string, before: number | null, since: number | null) => {
        const row = await this.#portalSession(String(session));
        if (!row || row.source === "tool") return null;
        // A link to a thread that was handed off opens the chat where it continues.
        const live = await store.liveSession(row);
        if (live && live.id !== row.id) return { ...(await readThreadPage(store, live, before, since)), moved_to: live.id };
        return readThreadPage(store, row, before, since);
      },
      thread_status: async (session: string, last: number, tools: number) => {
        const row = await this.#addressedSession(String(session));
        return row && row.source !== "tool" ? readThreadStatus(store, row, Math.min(50, Math.max(1, last)), Math.min(50, Math.max(0, tools))) : null;
      },
      chat_of: async (session: string) => {
        const row = await rt.store.getSession(String(session));
        return row?.source === "portal" ? row.chat_id : null;
      },
      chats_of: async (sessions: unknown) => Object.fromEntries(await store.chatsOf(strs(sessions), { source: "portal" })),
      title_of: async (session: string) => {
        const row = await this.#addressedSession(String(session));
        return row ? store.displayTitle(row) : null;
      },
      session_of: async (chat: string) => {
        const own = await rt.findChat("portal", String(chat), rt.profile);
        if (own) return own.id;
        for (const profile of rt.profiles()) {
          const other = await rt.findChat("portal", String(chat), profile);
          if (other) return other.id;
        }
        return null;
      },
      sessions_of: async (chats: unknown) => Object.fromEntries(await store.liveSessionsOf(strs(chats), { source: "portal", preferProfile: rt.profile })),
      set_title: async (session: string, title: string) => {
        const live = await this.#livePortalSession(String(session));
        await store.setTitle(live?.id ?? String(session), String(title));
      },
      set_archived: async (session: string, archived: boolean) => {
        const live = await this.#addressedSession(String(session));
        await store.setArchived(live?.id ?? String(session), Boolean(archived));
        if (archived && live) rt.emitThread({ event: "session_archived", profile: live.profile_name ?? "default", session: live.id });
      },
      is_archived: async (session: string) => {
        const row = await this.#addressedSession(String(session));
        return row?.source === "portal" && row.archived !== 0;
      },
      set_pinned: async (session: string, pinned: boolean) => {
        const live = await this.#livePortalSession(String(session));
        await store.setPinned(live?.id ?? String(session), Boolean(pinned));
      },
      set_snooze: async (session: string, until: number | null) => {
        const live = await this.#addressedSession(String(session));
        await store.setSnoozedUntil(live?.id ?? String(session), until === null || until === undefined ? null : Number(until));
        void this.#checkSnoozes();
      },
      is_snoozed: async (session: string) => {
        const row = await this.#addressedSession(String(session));
        return row?.source === "portal" && row.snoozed_until !== null && row.snoozed_until !== undefined;
      },
      set_yolo: async (chat: string) => {
        await store.setKv(`yolo:portal:${await this.#chatProfile(String(chat))}:${String(chat)}`, "1");
      },
      commands: () => rt.facade.commands(rt.profile),
      processes: (session: string) => (rt.facade.processes ? rt.facade.processes(rt.profile, String(session)) : []),
      process_log: (session: string, procId: string, lines?: number) =>
        rt.facade.processLog ? rt.facade.processLog(rt.profile, String(session), String(procId), Number(lines) || 200) : null,
      ...this.#settingsMethods(),
      restart_work: () => {
        const state = this.#options.gatewayState?.();
        return { instance: state?.instance ?? String(process.pid), rolling: Boolean(state), work: state?.retiring.flatMap(slot =>
          slot.threads.map(thread => ({ title: thread.title, tool: thread.tools.join(", "), status: "Finishing on " + slot.version }))) ?? [] };
      },
      gateway_handoff: () => {
        if (!this.#options.handoff) throw new ValueError("Gateway handoff is unavailable");
        return this.#options.handoff();
      },
      restart_thread: () => "Needs review",
      new_thread: async (chat: string, title?: string | null, cwd?: string | null, profile?: string | null) => {
        let directory: string | null = null;
        if (cwd) {
          directory = resolve(String(cwd).replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
          if (!existsSync(directory) || !statSync(directory).isDirectory()) {
            throw new ValueError("Working directory does not exist");
          }
        }
        const session = await rt.ensureChat("portal", String(chat), { title: title ?? null, cwd: directory, profile: profile ? String(profile) : undefined });
        return session.id;
      },
      adopt: async (chat: string, session: string) => {
        const row = await this.#portalSession(String(session));
        if (!row) throw new ValueError("No chat with that id");
        if (row.source === "portal") throw new ValueError("That chat is already in the portal");
        if (row.archived) throw new ValueError("That chat is archived");
        await db.updateTable("sessions").set({ source: "portal", chat_id: String(chat) }).where("id", "=", row.id).execute();
        return row.id;
      },
      inbound: (chat: string, text: string, files?: PortalFile[] | null, clientId?: string | null, sender?: { type?: unknown; id?: unknown } | null) => {
        const decoded = (files ?? []).map((f) => ({
          filename: String(f.filename),
          content_type: f.content_type,
          data: Buffer.from(String(f.data), "base64"),
        }));
        // Accepted here; reports started vs queued immediately while the turn runs on through hub calls.
        const from = sender?.type === "thread" && sender.id ? { type: "thread" as const, id: String(sender.id) } : undefined;
        return this.#startTurn(String(chat), String(text ?? ""), decoded, clientId ? String(clientId) : undefined, from);
      },
      send_now: async (session: string, id: string, timestamp: number) => {
        const row = await this.#portalSession(session);
        if (!row || row.source !== "portal" || (row.user_id !== null && row.user_id !== "owner")) return false;
        return rt.sendNow(row.id, id, timestamp);
      },
      resolve: async (request: { id?: unknown }, result: unknown) => {
        const id = typeof request?.id === "string" ? request.id : "";
        if (!(await rt.answerAsk(id, result))) throw new ValueError("That request is no longer open");
        return null;
      },
      set_session_model: (session: string, body: unknown) =>
        refusing(async () => rt.facade.setSessionModel(await this.#profileOf(String(session)), String(session), body)),
      active_turns: () => this.#activeTurns(),
      ...this.#voteMethods(),
      ...this.#memberMethods(),
    };
    return methods;
  }

  // Separate calls keep older gateways from silently accepting member input as the owner.
  #memberMethods() {
    const rt = this.runtime;
    const check = async (profile: string) => {
      const role = await rt.store.getKv(`portal:role:${profile}`);
      if ((role !== "user" && role !== "admin") || profile === "default" || !rt.profiles().includes(profile)) {
        throw new ValueError("Member profile unavailable");
      }
    };
    const thread = async (profile: string, id: string) => {
      const row = await rt.store.liveSession(id);
      if (!row || row.profile_name !== profile || !memberThread(row)) {
        throw new ValueError("No such chat");
      }
      return row;
    };
    return {
      member_profiles: () => ({ profile: rt.profile, profiles: rt.profiles() }),
      member_sessions: async (profile: string, archived = false) => {
        await check(profile);
        const rows = await rt.store.listSessions({ source: "portal", profileName: profile, archived, limit: 300 });
        return this.#listRows(rows.filter(memberThread));
      },
      member_model: async (profile: string, session?: string) => {
        await check(profile);
        // Model discovery can start local provider CLIs. Show only the configured route.
        const row = session ? await thread(profile, session) : null;
        const config = (await rt.config.get(profile)).model;
        const model = row?.model ?? config?.default ?? "";
        return {
          model, provider: row?.provider ?? config?.provider ?? "", effort: config?.reasoning_effort,
          speed: config?.service_tier === "priority" ? "fast" : config?.service_tier ?? "",
          overridden: Boolean(row?.provider || row?.model), contextWindow: contextWindowFor(model),
          efforts: [], speeds: [], providers: [], cacheRates6h: [],
        };
      },
      member_edit: async (profile: string, session: string, key: string, value: unknown) => {
        await check(profile);
        const { id } = await thread(profile, session);
        if (key === "title" && typeof value === "string") await rt.store.setTitle(id, value);
        else if (key === "pin" && typeof value === "boolean") await rt.store.setPinned(id, value);
        else if (key === "archive" && typeof value === "boolean") {
          await rt.store.setArchived(id, value);
          if (value) rt.emitThread({ event: "session_archived", profile, session: id });
        } else throw new ValueError("Invalid chat update");
        return id;
      },
      member_inbound: async (profile: string, session: string | null, text: string, clientId?: string) => {
        await check(profile);
        const body = text.trim();
        if (!body || (/^(?:\/|!model(?:\s|$))/.test(body) && !(session && body === "/stop"))) throw new ValueError("Send text only");
        const row = session === null
          ? await rt.ensureChat("portal", randomUUID().replaceAll("-", ""), { profile, userId: "member" })
          : await thread(profile, session);
        return this.#startTurn(row.chat_id!, body, [], clientId, undefined, profile);
      },
    };
  }

  /** The gateway log and the owner's own thumbs in a portal chat. */
  #voteMethods() {
    const rt = this.runtime;
    const db = rt.store.db;
    return {
      gateway_log: async (filters?: Record<string, unknown> | null) => {
        const f = filters ?? {};
        const profile = rt.profile;
        const page = await rt.gatewayView.stream(profile, { platform: strs(f.platform), channel: str(f.channel), user: strs(f.user), kind: str(f.kind),
          text: str(f.text), to: f.to === true, before: typeof f.before === "number" ? f.before : null });
        return { ...page, sources: this.#options.modules?.logSources(profile) ?? [] };
      },
      gateway_filters: () => rt.gatewayView.filters(rt.profile),
      gateway_message: async (platform: string, channel: string, messageId: string) => {
        const found = await rt.gatewayView.message(rt.profile, String(platform), String(channel), String(messageId));
        if (!found) throw new ValueError("No message with that id");
        return found;
      },
      gateway_context: async (platform: string, channel: string, messageId: string, dir?: string | null) => {
        const direction = dir === "older" || dir === "newer" ? dir : "around";
        const found = await rt.gatewayView.context(rt.profile, String(platform), String(channel), String(messageId), direction);
        if (!found) throw new ValueError("No message with that id");
        return found;
      },
      docs_list: () => listCachedDocs(rt.profileHome(rt.profile)),
      docs_read: (docId: string, tab?: string | null) => {
        try {
          return readCachedDocContent(rt.profileHome(rt.profile), String(docId ?? ""), str(tab));
        } catch (error) {
          if (error instanceof DocNotFoundError) throw new ValueError(error.message);
          throw error;
        }
      },
      docs_search: (query: string, limit?: number | null) =>
        searchCachedDocs(rt.profileHome(rt.profile), String(query ?? ""), typeof limit === "number" ? limit : 30),
      docs_asset: (docId: string, name: string) => {
        try {
          return resolveCachedDocAsset(rt.profileHome(rt.profile), String(docId ?? ""), String(name ?? ""));
        } catch (error) {
          if (error instanceof DocNotFoundError) throw new ValueError(error.message);
          throw error;
        }
      },
      desktops: () => this.#listDesktops(),
      desktop_open: async (name: string, createOnly?: boolean) => {
        const { state, since, viewer, cdp, owner } = await this.#desktop(rt.profile, "open", name, Boolean(createOnly)) as DesktopStatus;
        return { name, state, since, viewer, cdp, owner };
      },
      desktop_stop: (name: string) => this.#desktop(rt.profile, "stop", name),
      desktop_purge: (name: string) => this.#desktop(rt.profile, "purge", name),
      chat_votes: async (session: string) => {
        const row = await this.#portalSession(String(session));
        return row ? rt.votes.portalVotes(row.id) : {};
      },
      // The owner's thumbs on a reply in a portal chat; 0 takes it back.
      set_vote: async (session: string, rowId: number, vote: number) => {
        const row = await this.#portalSession(String(session));
        if (!row) throw new ValueError("No chat with that id");
        const reply = await db.selectFrom("messages").select(["id", "content"]).where("id", "=", Number(rowId))
          .where("session_id", "=", row.id).where("role", "=", "assistant").executeTakeFirst();
        if (!reply) throw new ValueError("No reply with that id in this chat");
        if (vote === 1 || vote === -1) {
          await rt.votes.cast({ platform: "portal", channel: row.id, messageId: String(reply.id), voter: "owner", voterName: "You",
            profile: rt.profile, vote, text: reply.content, reply: { sessionId: row.id, rowId: Number(reply.id) } });
        } else {
          await rt.votes.retract("portal", row.id, String(reply.id), "owner");
        }
        return null;
      },
    };
  }

  #desktop(profile: string, method: string, ...args: unknown[]) {
    return refusing(() => {
      if (!this.#options.modules) throw new ValueError("Modules aren't available here");
      return this.#options.modules.call(profile, "desktops", method, ...args);
    });
  }

  async #listDesktops() {
    const profile = this.runtime.profile;
    const rows = await this.#desktop(profile, "list") as DesktopStatus[];
    const result = [];
    // Limit simultaneous screen captures. A missing screenshot must not hide the desktop controls.
    for (let i = 0; i < rows.length; i += 4) {
      const batch = rows.slice(i, i + 4);
      result.push(...await Promise.all(batch.map(async ({ name, state, since, viewer, cdp, owner, task, stack }) => {
        const live = owner ? await this.#livePortalSession(owner) : null;
        const preview = state === "running" ? await this.#desktop(profile, "preview", name).catch(() => null) : null;
        return { name, state, since, viewer, cdp, owner, owner_chat: live?.source === "portal" ? live.id : null,
          task: task ?? undefined, stack: stack ?? undefined, preview: preview ?? undefined };
      })));
    }
    if (this.runtime.profile !== profile) throw new ValueError("Profile changed while listing desktops");
    return result;
  }

  #settingsMethods() {
    const rt = this.runtime;
    const ownerProfiles = async () => {
      const profiles = rt.profiles();
      const roles = await Promise.all(profiles.map(name => rt.store.getKv(`portal:role:${name}`)));
      return { profile: rt.profile, profiles: profiles.filter((_, i) => roles[i] === null) };
    };
    const signIns = () => {
      if (!rt.facade.signIns) throw new ValueError("Provider sign-in is unavailable");
      return rt.facade.signIns;
    };
    return {
      profiles: ownerProfiles,
      use_profile: async (name: string) => {
        if (await rt.store.getKv(`portal:role:${name}`) !== null) throw new ValueError("This profile belongs to a member");
        await refusing(() => rt.useProfile(String(name)));
        await rt.ensureChat("portal", HOME_CHANNEL, { title: CHANNELS[HOME_CHANNEL] });
        void this.#checkSnoozes();
        return ownerProfiles();
      },
      models: (forceRefresh?: boolean) => rt.facade.models(rt.profile, forceRefresh === true),
      model: () => rt.facade.model(rt.profile),
      usage: (provider?: string) => rt.facade.usage?.(rt.profile, provider) ?? null,
      use_reset: (provider: string, account = "", force = false, grant = "") =>
        refusing(() => rt.facade.useReset?.(rt.profile, provider, account, force === true, grant) ?? null),
      secrets: () => rt.vault().list(),
      secret: (name: string) => refusing(() => rt.vault().get(String(name))),
      set_secret: (name: string, value: string, note?: string | null) =>
        refusing(() => {
          rt.vault().put(String(name), String(value ?? ""), { note: note ?? undefined, origin: "you" });
        }),
      create_secret: (name: string, value: string, note?: string | null) =>
        refusing(() => rt.vault().put(String(name), String(value ?? ""), { note: note ?? undefined, origin: "you", createOnly: true }) !== null),
      remove_secret: (name: string) => refusing(() => rt.vault().remove(String(name))),
      providers: () => rt.facade.providers(rt.profile),
      set_custom_provider: (body: unknown) => refusing(() => {
        if (!rt.facade.setCustomProvider) throw new ValueError("Saving custom providers isn't available here");
        return rt.facade.setCustomProvider(rt.profile, body);
      }),
      set_provider_key: (slug: string, value: string) =>
        refusing(() => {
          if (!rt.facade.setProviderKey) throw new ValueError("Saving provider keys isn't available here");
          return rt.facade.setProviderKey(rt.profile, String(slug), String(value ?? ""));
        }),
      remove_provider_key: (slug: string) =>
        refusing(() => {
          if (!rt.facade.removeProviderKey) throw new ValueError("Removing provider keys isn't available here");
          return rt.facade.removeProviderKey(rt.profile, String(slug));
        }),
      start_provider_signin: (slug: string) => refusing(async () => {
        if (slug !== "openai-codex") throw new ValueError("Open the provider's account panel to sign in");
        const prompt = await signIns().start(rt.rootHome, slug);
        if (prompt.mode !== "code") throw new ValueError("This provider requires an account sign-in");
        return { session_id: prompt.attempt, verification_url: prompt.verification_url, user_code: prompt.user_code,
          poll_interval: prompt.poll_interval, expires_in: 900 };
      }),
      provider_signin: (slug: string, attempt: string) => refusing(() => {
        const state = signIns().poll(rt.rootHome, slug, attempt);
        return { status: state.status === "done" ? "approved" : state.status, error: state.status === "error" ? state.error : null };
      }),
      start_account_signin: (slug: string) => refusing(() => signIns().start(rt.rootHome, slug)),
      finish_account_signin: (slug: string, attempt: string, code: string) =>
        refusing(() => signIns().finish(rt.rootHome, slug, attempt, String(code ?? ""))),
      account_signin: (slug: string, attempt: string) => refusing(() => signIns().poll(rt.rootHome, slug, attempt)),
      cancel_account_signin: (slug: string, attempt: string) => refusing(() => signIns().cancel(rt.rootHome, slug, attempt)),
      remove_account: unsupported("Removing accounts"),
      mcp_servers: () => rt.facade.mcpServers(rt.profile),
      mcp_catalog: () => [],
      mcp_install: unsupported("Installing MCP servers"),
      mcp_add: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.mcpAdd) throw new ValueError("Adding MCP servers isn't available here");
          return rt.facade.mcpAdd(rt.profile, body);
        }),
      mcp_set_enabled: (name: string, enabled: boolean) =>
        refusing(() => {
          if (!rt.facade.mcpSetEnabled) throw new ValueError("Turning MCP servers on and off isn't available here");
          return rt.facade.mcpSetEnabled(rt.profile, String(name), Boolean(enabled));
        }),
      mcp_remove: (name: string) =>
        refusing(() => {
          if (!rt.facade.mcpRemove) throw new ValueError("Removing MCP servers isn't available here");
          return rt.facade.mcpRemove(rt.profile, String(name));
        }),
      mcp_test: (name: string) =>
        refusing(() => {
          if (!rt.facade.mcpTest) throw new ValueError("Testing MCP servers isn't available here");
          return rt.facade.mcpTest(rt.profile, String(name));
        }),
      mcp_set_tools: (name: string, tools: string[], on: string[]) =>
        refusing(() => {
          if (!rt.facade.mcpSetTools) throw new ValueError("Choosing MCP tools isn't available here");
          return rt.facade.mcpSetTools(rt.profile, String(name), Array.isArray(tools) ? tools.map(String) : [], Array.isArray(on) ? on.map(String) : []);
        }),
      mcp_start_signin: (name: string, redirectUri: string) =>
        refusing(() => {
          if (!rt.facade.mcpStartSignin) throw new ValueError("MCP sign-in isn't available here");
          return rt.facade.mcpStartSignin(rt.profile, String(name), String(redirectUri));
        }),
      mcp_signin: (flow: string) =>
        refusing(() => {
          if (!rt.facade.mcpSignin) throw new ValueError("MCP sign-in isn't available here");
          return rt.facade.mcpSignin(String(flow));
        }),
      mcp_cancel_signin: (flow: string) =>
        refusing(() => {
          if (!rt.facade.mcpCancelSignin) throw new ValueError("MCP sign-in isn't available here");
          rt.facade.mcpCancelSignin(String(flow));
        }),
      mcp_oauth_callback: (name: string, code: unknown, state: unknown, error: unknown, iss: unknown) =>
        refusing(() => {
          if (!rt.facade.mcpOauthCallback) return "expired";
          return rt.facade.mcpOauthCallback(String(name), queryValue(code), queryValue(state), queryValue(error), queryValue(iss));
        }),
      model_options: (provider: string, model: string) =>
        refusing(() => {
          if (!rt.facade.modelOptions) throw new ValueError("Model options aren't available here");
          return rt.facade.modelOptions(rt.profile, String(provider), String(model));
        }),
      set_model_options: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setModelOptions) throw new ValueError("Model options aren't available here");
          return rt.facade.setModelOptions(rt.profile, body);
        }),
      session_model: async (session: string) => rt.facade.sessionModel(await this.#profileOf(String(session)), String(session)),
      slack_judge: () => rt.facade.slackJudge?.(rt.profile) ?? null,
      set_slack_judge: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setSlackJudge) throw new ValueError("The Slack judge isn't available here");
          return rt.facade.setSlackJudge(rt.profile, body);
        }),
      comment_judge: () => rt.facade.commentJudge?.(rt.profile) ?? null,
      set_comment_judge: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setCommentJudge) throw new ValueError("The comment judge isn't available here");
          return rt.facade.setCommentJudge(rt.profile, body);
        }),
      modules: () => this.#options.modules?.view(rt.profile) ?? null,
      module_account: (name: string, id: string) => refusing(() => {
        if (!this.#options.modules) throw new ValueError("Modules aren't available here");
        return this.#options.modules.account(rt.profile, name, id);
      }),
      set_module: (name: string, change: unknown) =>
        refusing(() => {
          if (!this.#options.modules) throw new ValueError("Modules aren't available here");
          return this.#options.modules.set(rt.profile, String(name), ModuleChangeSchema.parse(change));
        }),
      comment_watch_list: () => this.#driveComments("list"),
      comment_watch_add: (file: unknown, home: unknown) => this.#driveComments("add", file, home),
      comment_watch_remove: (id: unknown) => this.#driveComments("remove", id),
    };
  }

  #driveComments(method: string, ...args: unknown[]) {
    return refusing(() => {
      if (!this.#options.modules) throw new ValueError("Modules aren't available here");
      return this.#options.modules.call(this.runtime.profile, "drive_comments", method, ...args);
    });
  }
}
