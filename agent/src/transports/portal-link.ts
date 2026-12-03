/**
 * The gateway's end of the Nako Portal link (`dashboard/portal/link.py` in nako-portal).
 *
 * The portal server listens on loopback at `<local-url>/gateway`; this dials in with the
 * server's local token and answers the hub's backend calls over one WebSocket, while telling
 * the hub what happens in portal threads. Frames are JSON: a call is `{id, call, args}`, its
 * answer `{id, result}` or `{id, error, type}` where `type` is "value", "connection" or "other".
 */
import { storedToolCalls } from "../db/tool-calls.ts";
import { randomUUID } from "node:crypto";
import { readBuildInfo } from "../build-info.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { MessageRow, SessionRow } from "../db/schemas.ts";
import type { MessageSender } from "../db/sessions.ts";
import type { GatewayState } from "../gateway/handover.ts";
import type { InboundFile, NakoRuntime, RuntimeEvent, TurnSink } from "../runtime.ts";
import { startTally } from "../trace.ts";
import { groupBy, phasesOf, timedTurns, turnSteps } from "../trace-report.ts";

import { LinkConnectionError, Peer, ValueError } from "./portal-peer.ts";
export { CALL_TIMEOUT_MS, LinkConnectionError, Peer, ValueError } from "./portal-peer.ts";
export const HOME_CHANNEL = "inbox";
export const NEW_THREAD = "new";
export const CHANNELS: Record<string, string> = { inbox: "Notifications" };
const RESULT_CHARS = 2000;
const CONTEXT_CHARS = 80;

/** Turns sent per page of timings. */
const TIMINGS_PAGE = 50;

export const BACKEND_SYNC = [
  "agent_errors", "turn_timings", "turn_timeline", "search_sessions", "sessions", "archived_sessions", "thread", "thread_page", "chat_of", "title_of",
  "session_of", "set_title", "set_archived", "is_archived", "set_pinned", "set_yolo", "commands", "processes",
  "process_log", "sign_off", "sign_off_models", "sign_off_model", "set_sign_off_model", "profiles", "use_profile",
  "models", "model", "usage", "use_reset", "secrets", "secret", "set_secret", "remove_secret", "providers",
  "set_provider_key", "remove_provider_key", "start_provider_signin", "provider_signin", "start_account_signin",
  "finish_account_signin", "account_signin", "cancel_account_signin", "remove_account", "mcp_servers", "mcp_catalog",
  "mcp_install", "mcp_add", "mcp_set_enabled", "mcp_remove", "mcp_test", "mcp_set_tools", "mcp_start_signin",
  "mcp_signin", "mcp_cancel_signin", "mcp_oauth_callback", "model_options", "set_model_options", "session_model",
  "slack_judge", "set_slack_judge",
  "votes", "chat_votes", "set_vote",
] as const;
export const BACKEND_ASYNC = ["restart_work", "restart_thread", "gateway_handoff", "new_thread", "adopt", "inbound", "resolve", "set_session_model"] as const;
export const HUB_CALLS = [
  "turn_started", "turn_finished", "outgoing", "ask", "tool", "message_steered", "sync_turns",
  "sessions_changed", "secrets_changed", "providers_changed", "mcp_changed", "release_queued",
] as const;

export type BackendMethod = (typeof BACKEND_SYNC)[number] | (typeof BACKEND_ASYNC)[number];
export type HubCall = (typeof HUB_CALLS)[number];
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
  handoff?: () => Promise<GatewayState>;
  retryMs?: number;
  maxRetryMs?: number;
  callTimeoutMs?: number;
};

export type PortalFile = { filename: string; content_type?: string; data: string };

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

function toolContext(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "url", "query", "pattern", "name", "code"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0]!.slice(0, CONTEXT_CHARS);
  }
  const first = Object.values(args).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return (first ?? "").trim().split("\n")[0]!.slice(0, CONTEXT_CHARS);
}

type CallInfo = { name: string | null; args: Record<string, unknown> };

function collectCalls(toolCalls: string, calls: Map<string, CallInfo>): void {
  for (const call of storedToolCalls(toolCalls)) {
    calls.set(call.id, { name: call.name || null, args: call.arguments });
  }
}

function toolMessage(row: MessageRow, call: CallInfo | undefined, results: boolean): Record<string, unknown> {
  const args = call?.args ?? {};
  return {
    role: "tool",
    name: call?.name ?? row.tool_name ?? "tool",
    context: toolContext(args),
    timestamp: row.timestamp,
    ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}),
    ...(results ? { result: (row.content ?? "").slice(0, RESULT_CHARS) } : {}),
  };
}

/** A transcript in the portal's display shape: prompts, replies, and tool calls with results.
 * `calls`: the tool calls made before these rows. `results`: keep the start of each tool's result. */
export function projectThread(rows: readonly MessageRow[], calls = new Map<string, CallInfo>(), results = true): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (row.role === "assistant" && row.tool_calls) collectCalls(row.tool_calls, calls);
    let message: Record<string, unknown> | null = null;
    if (row.role === "tool") {
      message = toolMessage(row, row.tool_call_id ? calls.get(row.tool_call_id) : undefined, results);
    } else if ((row.role === "user" || row.role === "assistant") && row.content?.trim()) {
      message = {
        role: row.role,
        text: row.content,
        row_id: row.id,
        timestamp: row.timestamp,
        ...(row.display_kind ? { display_kind: row.display_kind } : {}),
        ...(row.role === "user" && row.sender_type ? { origin: { type: row.sender_type, id: row.sender_id ?? null } } : {}),
        ...(row.reasoning ? { reasoning: row.reasoning } : {}),
      };
    }
    if (message) {
      if (!results) message.storedId = row.id;
      messages.push(message);
    }
  }
  return messages;
}

/** The calls made before `rows` that their tool results answer, found by reading back through the
 * chat's earlier tool-calling replies. */
async function earlierCalls(store: NakoRuntime["store"], sessionId: string, rows: readonly MessageRow[]): Promise<Map<string, CallInfo>> {
  const made = new Set<string>(), wanted = new Set<string>();
  for (const row of rows) {
    if (row.role === "tool" && row.tool_call_id && !made.has(row.tool_call_id)) wanted.add(row.tool_call_id);
    if (row.role === "assistant" && row.tool_calls) for (const call of storedToolCalls(row.tool_calls)) made.add(call.id);
  }
  const calls = new Map<string, CallInfo>();
  const batch = 200;
  for (let before: number | undefined = rows.at(0)?.id; wanted.size && before !== undefined;) {
    const found = await store.getToolCallRows(sessionId, before, batch);
    for (const row of found) {
      // Newest first, and within a row its last call by an id, as collectCalls keeps it.
      for (const call of storedToolCalls(row.tool_calls).toReversed()) {
        if (wanted.delete(call.id)) calls.set(call.id, { name: call.name || null, args: call.arguments });
      }
    }
    before = found.length === batch ? found.at(-1)!.id : undefined;
  }
  return calls;
}

async function followingRows(store: NakoRuntime["store"], sessionId: string, boundary: number | null, refresh: boolean) {
  const rows: MessageRow[] = [];
  if (boundary !== null) {
    let next = boundary;
    for (;;) {
      const batch = await store.getMessageWindow(sessionId, { before: null, after: next, limit: refresh ? 512 : 32 });
      rows.push(...batch.rows);
      if (!batch.more || (!refresh && batch.rows.some(r => r.role === "user" && r.content?.trim()))) break;
      next = batch.rows.at(-1)!.id + 1;
    }
  }
  return rows;
}

/** Read until the page has a preceding ordinary prompt. That prompt resets quiet replies, posts
 * and restatement matching, so no earlier row can change the page. For older pages the next
 * prompt also settles turn endings to the right, even when the cursor names a now-hidden row. */
async function readThreadPage(store: NakoRuntime["store"], session: SessionRow, before: number | null, since: number | null) {
  const { RESTATED, asNotification, forApp, fromThread, isShown, openedMessages, page: transcriptPage, withoutSteerOrigin } = await import("../../../portal/server/transcript/transcript.ts");
  const boundary = since ?? before;
  let rows = await followingRows(store, session.id, boundary, since !== null);
  let end = boundary, limit = 128;
  for (;;) {
    const batch = await store.getMessageWindow(session.id, { before: end, after: null, limit });
    rows = batch.rows.concat(rows);
    const projected = projectThread(rows, new Map(), false);
    const shown = openedMessages(projected, { posts: session.source === "portal" && session.chat_id === HOME_CHANNEL }) as Record<string, unknown>[];
    const eligible = shown.filter(m => since !== null ? Number(m.storedId) >= since : before === null || Number(m.storedId) < before);
    const [from, selected] = since !== null ? [0, eligible] : transcriptPage(eligible);
    const first = selected[0] as Record<string, unknown> | undefined;
    const firstId = first ? Number(first.storedId) : boundary;
    const reset = firstId !== null && projected.some(m => {
      if (Number(m.storedId) >= firstId || m.role !== "user" || !isShown(m)) return false;
      const user = asNotification(fromThread(withoutSteerOrigin(m))) as Record<string, unknown>;
      return user.role === "user" && !RESTATED.test(String(user.text));
    });
    if (!batch.more || (reset && (since !== null || from > 0))) {
      const older = firstId !== null && shown.some(m => Number(m.storedId) < firstId);
      // Resolve calls outside the retained window only when a tool on the page needs one.
      const calls = selected.some(m => (m as Record<string, unknown>).role === "tool") ? await earlierCalls(store, session.id, rows) : new Map<string, CallInfo>();
      if (calls.size) {
        const tools = projectThread(rows, calls, false);
        const byId = new Map(projected.map((m, i) => [m.storedId, tools[i]!]));
        for (const m of selected as Record<string, unknown>[]) if (m.role === "tool") Object.assign(m, byId.get(m.storedId));
      }
      return { cursor: older ? firstId : 0, messages: selected.map(forApp) };
    }
    end = rows[0]!.id;
    limit = Math.min(limit * 2, 2048);
  }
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
      const active = this.runtime.activePortalTurns();
      if (active.length) this.tell("sync_turns", active);
      for (const waiter of this.#connectedWaiters.splice(0)) waiter();
      void this.#openHomeChannels();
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
    this.#peer?.close();
    this.#peer = null;
    this.#ws = null;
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
  tell(method: HubCall, ...args: unknown[]): void {
    this.call(method, ...args).catch((error: unknown) => {
      if (!(error instanceof LinkConnectionError)) console.warn(`portal: telling the hub ${method} failed:`, error);
    });
  }

  /** Hub calls about one chat, one after another, so a reply never lands before its turn starts. */
  #inOrder(chat: string, method: HubCall, ...args: unknown[]): Promise<void> {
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

  /** Posts a message into a portal thread outside a turn (cron, another platform); returns the chat. */
  async post(chat: string, text: string): Promise<string> {
    const target = chat || HOME_CHANNEL;
    let session: SessionRow | null;
    if (target === NEW_THREAD) {
      const chatId = randomUUID().replaceAll("-", "").slice(0, 16);
      const title = (text.trim().split("\n")[0] || "new thread").slice(0, 80);
      session = await this.runtime.ensureChat("portal", chatId, { title });
    } else if (target === HOME_CHANNEL) {
      session = await this.runtime.ensureChat("portal", target, { title: CHANNELS[target] });
    } else {
      const row = await this.runtime.store.getSession(target);
      if (row && (row.source !== "portal" || (row.profile_name ?? "default") !== this.runtime.profile || row.ended_at !== null)) {
        throw new ValueError(`Portal thread not found: ${target}`);
      }
      session = row ?? await this.runtime.findChat("portal", target);
    }
    if (!session?.chat_id) throw new ValueError(`Portal thread not found: ${target}`);
    await this.runtime.store.appendMessage({ sessionId: session.id, role: "assistant", content: text });
    this.tell("outgoing", session.chat_id, randomUUID().replaceAll("-", ""), text);
    this.tell("sessions_changed");
    return session.chat_id;
  }

  async #portalSession(id: string): Promise<SessionRow | null> {
    const row = await this.runtime.store.getSession(id);
    return row && (row.profile_name ?? "default") === this.runtime.profile ? row : null;
  }

  async #previews(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.runtime.store.db
      .selectFrom("messages")
      .select(["session_id", "content"])
      .where(
        "id",
        "in",
        this.runtime.store.db
          .selectFrom("messages")
          .select((eb) => eb.fn.min("id").as("id"))
          .where("session_id", "in", ids)
          .where("role", "=", "user")
          .groupBy("session_id"),
      )
      .execute();
    return new Map(rows.map((r) => [r.session_id, (r.content ?? "").replace(/\s+/g, " ").trim().slice(0, 120)]));
  }

  async #listRows(rows: readonly SessionRow[]): Promise<Record<string, unknown>[]> {
    const previews = await this.#previews(rows.map((r) => r.id));
    return rows.map((r) => ({
      id: r.id,
      chat_id: r.chat_id,
      title: r.title,
      preview: previews.get(r.id) ?? "",
      source: r.source,
      started_at: r.started_at,
      last_active: r.last_activity_at ?? r.started_at,
      message_count: r.message_count,
      pinned: r.pinned !== 0,
      archived: r.archived !== 0,
    }));
  }

  async #startTurn(chat: string, text: string, files: InboundFile[], id?: string, sender?: MessageSender): Promise<Record<string, unknown>> {
    const profile = this.runtime.profile;
    const { accepted, done } = await this.runtime.acceptInbound(
      { platform: "portal", chatId: chat, text, id, files, profile, userId: "owner", displayName: "you", sender },
      this.sinkFor(chat),
    );
    void done.catch((error: unknown) => console.error(`portal: the turn in ${chat} failed`, error));
    return {
      delivery: accepted.delivery,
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
      search_sessions: async (query: string) => {
        const hits = await store.searchMessages(String(query ?? ""), { limit: 100 });
        const portal = hits.filter((h) => h.source === "portal");
        const ids = [...new Set(portal.map((h) => h.sessionId))];
        if (ids.length === 0) return [];
        const owned = await db
          .selectFrom("sessions")
          .select("id")
          .where("id", "in", ids)
          .where("profile_name", "=", rt.profile)
          .where("ended_at", "is", null)
          .execute();
        const keep = new Set(owned.map((r) => r.id));
        const seen = new Set<string>();
        const out: Record<string, unknown>[] = [];
        for (const hit of portal) {
          if (!keep.has(hit.sessionId) || seen.has(hit.sessionId)) continue;
          seen.add(hit.sessionId);
          out.push({ id: hit.sessionId, title: hit.title || "untitled", snippet: hit.snippet, archived: hit.archived, at: hit.timestamp });
        }
        return out.slice(0, 20);
      },
      sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", profileName: rt.profile, limit: 300 })),
      archived_sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", archived: true, profileName: rt.profile, limit: 300 })),
      thread: async (session: string) => {
        const row = await this.#portalSession(String(session));
        if (!row || row.source === "tool") return null;
        const messages = projectThread(await store.getMessages(row.id));
        return { title: row.title ?? "", messages, source: row.source };
      },
      thread_page: async (session: string, before: number | null, since: number | null) => {
        const row = await this.#portalSession(String(session));
        if (!row || row.source === "tool") return null;
        const paged = await readThreadPage(store, row, before, since);
        return { title: row.title ?? "", source: row.source, ...paged, last_active: await store.lastShownTimestamp(row.id) };
      },
      chat_of: async (session: string) => {
        const row = await this.#portalSession(String(session));
        return row?.source === "portal" ? row.chat_id : null;
      },
      title_of: async (session: string) => {
        const row = await this.#portalSession(String(session));
        return row ? (row.title ?? "") : null;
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
      set_title: async (session: string, title: string) => {
        await store.setTitle(String(session), String(title));
      },
      set_archived: async (session: string, archived: boolean) => {
        await store.setArchived(String(session), Boolean(archived));
      },
      is_archived: async (session: string) => {
        const row = await this.#portalSession(String(session));
        return row?.source === "portal" && row.archived !== 0;
      },
      set_pinned: async (session: string, pinned: boolean) => {
        await store.setPinned(String(session), Boolean(pinned));
      },
      set_yolo: async (chat: string) => {
        await store.setKv(`yolo:portal:${rt.profile}:${String(chat)}`, "1");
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
      new_thread: async (chat: string, title?: string | null, cwd?: string | null) => {
        let directory: string | null = null;
        if (cwd) {
          directory = resolve(String(cwd).replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
          if (!existsSync(directory) || !statSync(directory).isDirectory()) {
            throw new ValueError("Working directory does not exist");
          }
        }
        const session = await rt.ensureChat("portal", String(chat), { title: title ?? null, cwd: directory });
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
      resolve: async (request: { id?: unknown }, result: unknown) => {
        const id = typeof request?.id === "string" ? request.id : "";
        if (!(await rt.answerAsk(id, result))) throw new ValueError("That request is no longer open");
        return null;
      },
      set_session_model: (session: string, body: unknown) =>
        refusing(() => rt.facade.setSessionModel(rt.profile, String(session), body)),
      ...this.#voteMethods(),
    };
    return methods;
  }

  /** Thumbs on replies: the Votes page, and the owner's own thumbs in a portal chat. */
  #voteMethods() {
    const rt = this.runtime;
    const db = rt.store.db;
    return {
      votes: (platform?: string | null, vote?: number | null, before?: number | null) =>
        rt.votes.list(rt.profile, { platform: platform ? String(platform) : null, vote: vote === 1 || vote === -1 ? vote : null, before: before ?? null }),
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

  #settingsMethods() {
    const rt = this.runtime;
    const signIns = () => {
      if (!rt.facade.signIns) throw new ValueError("Provider sign-in is unavailable");
      return rt.facade.signIns;
    };
    return {
      sign_off: () => null,
      sign_off_models: () => [],
      sign_off_model: () => ({ provider: "auto", model: "" }),
      set_sign_off_model: unsupported("Choosing the sign-off model"),
      profiles: () => ({ profile: rt.profile, profiles: rt.profiles() }),
      use_profile: async (name: string) => {
        await refusing(() => rt.useProfile(String(name)));
        await rt.ensureChat("portal", HOME_CHANNEL, { title: CHANNELS[HOME_CHANNEL] });
        return { profile: rt.profile, profiles: rt.profiles() };
      },
      models: () => rt.facade.models(rt.profile),
      model: () => rt.facade.model(rt.profile),
      usage: () => rt.facade.usage?.(rt.profile) ?? null,
      use_reset: (provider: string, account = "", force = false, grant = "") =>
        refusing(() => rt.facade.useReset?.(rt.profile, provider, account, force === true, grant) ?? null),
      secrets: () => rt.vault().list(),
      secret: (name: string) => refusing(() => rt.vault().get(String(name))),
      set_secret: (name: string, value: string, note?: string | null) =>
        refusing(() => {
          rt.vault().put(String(name), String(value ?? ""), { note: note ?? undefined, origin: "you" });
        }),
      remove_secret: (name: string) => refusing(() => rt.vault().remove(String(name))),
      providers: () => rt.facade.providers(rt.profile),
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
        const prompt = await signIns().start(rt.profileHome(rt.profile), slug);
        if (prompt.mode !== "code") throw new ValueError("This provider requires an account sign-in");
        return { session_id: prompt.attempt, verification_url: prompt.verification_url, user_code: prompt.user_code,
          poll_interval: prompt.poll_interval, expires_in: 900 };
      }),
      provider_signin: (slug: string, attempt: string) => refusing(() => {
        const state = signIns().poll(rt.profileHome(rt.profile), slug, attempt);
        return { status: state.status === "done" ? "approved" : state.status, error: state.status === "error" ? state.error : null };
      }),
      start_account_signin: (slug: string) => refusing(() => signIns().start(rt.profileHome(rt.profile), slug)),
      finish_account_signin: (slug: string, attempt: string, code: string) =>
        refusing(() => signIns().finish(rt.profileHome(rt.profile), slug, attempt, String(code ?? ""))),
      account_signin: (slug: string, attempt: string) => refusing(() => signIns().poll(rt.profileHome(rt.profile), slug, attempt)),
      cancel_account_signin: (slug: string, attempt: string) => refusing(() => signIns().cancel(rt.profileHome(rt.profile), slug, attempt)),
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
      session_model: (session: string) => rt.facade.sessionModel(rt.profile, String(session)),
      slack_judge: () => rt.facade.slackJudge?.(rt.profile) ?? null,
      set_slack_judge: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setSlackJudge) throw new ValueError("The Slack judge isn't available here");
          return rt.facade.setSlackJudge(rt.profile, body);
        }),
    };
  }
}
