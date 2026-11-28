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
import { sql } from "kysely";
import { z } from "zod";
import type { MessageRow, SessionRow } from "../db/schemas.ts";
import type { InboundFile, NakoRuntime, RuntimeEvent, TurnSink } from "../runtime.ts";

export const CALL_TIMEOUT_MS = 180_000;
export const HOME_CHANNEL = "inbox";
export const NEW_THREAD = "new";
export const CHANNELS: Record<string, string> = { inbox: "Notifications", reviews: "Reviews" };
const NOT_OUTSIDE = ["portal", "tool"];
const OUTSIDE_PAGE = 50;
const RESULT_CHARS = 2000;
const CONTEXT_CHARS = 80;

export const BACKEND_SYNC = [
  "search_sessions", "sessions", "outside_sessions", "archived_sessions", "thread", "chat_of", "title_of",
  "session_of", "set_title", "set_archived", "is_archived", "set_pinned", "set_yolo", "commands", "processes",
  "process_log", "sign_off", "sign_off_models", "sign_off_model", "set_sign_off_model", "profiles", "use_profile",
  "models", "model", "usage", "use_reset", "secrets", "secret", "set_secret", "remove_secret", "providers",
  "set_provider_key", "remove_provider_key", "start_provider_signin", "provider_signin", "start_account_signin",
  "finish_account_signin", "account_signin", "cancel_account_signin", "remove_account", "mcp_servers", "mcp_catalog",
  "mcp_install", "mcp_add", "mcp_set_enabled", "mcp_remove", "mcp_test", "mcp_set_tools", "mcp_start_signin",
  "mcp_signin", "mcp_cancel_signin", "mcp_oauth_callback", "model_options", "set_model_options", "session_model",
] as const;
export const BACKEND_ASYNC = ["restart_work", "restart_thread", "new_thread", "adopt", "inbound", "resolve", "set_session_model"] as const;
export const HUB_CALLS = [
  "turn_started", "turn_finished", "outgoing", "ask", "tool", "outside",
  "sessions_changed", "secrets_changed", "providers_changed", "mcp_changed",
] as const;

export type BackendMethod = (typeof BACKEND_SYNC)[number] | (typeof BACKEND_ASYNC)[number];
export type HubCall = (typeof HUB_CALLS)[number];
type Method = (...args: never[]) => unknown;

/** A refusal the person should read ("value" on the wire). */
export class ValueError extends Error {
  override name = "ValueError";
}

/** The link is down ("connection" on the wire). */
export class LinkConnectionError extends Error {
  override name = "ConnectionError";
}

const FrameSchema = z.looseObject({
  id: z.unknown().optional(),
  call: z.string().optional(),
  args: z.array(z.unknown()).nullish(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  type: z.string().optional(),
});

/** Bun's client takes headers; the DOM lib's constructor type doesn't know that. */
const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** One open link: calls the other side's methods and answers its calls, until it closes. */
export class Peer {
  readonly #send: (frame: string) => void;
  readonly #methods: Record<string, Method>;
  readonly #pending = new Map<string, Pending>();
  readonly #timeoutMs: number;
  #closed = false;

  constructor(send: (frame: string) => void, methods: Record<string, Method>, timeoutMs = CALL_TIMEOUT_MS) {
    this.#send = send;
    this.#methods = methods;
    this.#timeoutMs = timeoutMs;
  }

  call(method: string, ...args: unknown[]): Promise<unknown> {
    if (this.#closed) return Promise.reject(new LinkConnectionError("the link closed"));
    const id = randomUUID().replaceAll("-", "").slice(0, 16);
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new LinkConnectionError(`${method} timed out`));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        this.#send(JSON.stringify({ id, call: method, args }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new LinkConnectionError("the link closed"));
      }
    });
  }

  receive(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const frame = FrameSchema.safeParse(parsed);
    if (!frame.success) return;
    if (frame.data.call !== undefined) {
      void this.#answer(frame.data.id, frame.data.call, frame.data.args ?? []);
      return;
    }
    const id = typeof frame.data.id === "string" ? frame.data.id : null;
    const pending = id === null ? undefined : this.#pending.get(id);
    if (!pending || id === null) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if ("error" in frame.data) {
      const message = String(frame.data.error ?? "") || "the other side failed";
      const kind = frame.data.type;
      pending.reject(kind === "value" ? new ValueError(message) : kind === "connection" ? new LinkConnectionError(message) : new Error(message));
    } else {
      pending.resolve(frame.data.result ?? null);
    }
  }

  async #answer(id: unknown, call: string, args: unknown[]): Promise<void> {
    let reply: Record<string, unknown>;
    try {
      const method = Object.hasOwn(this.#methods, call) ? this.#methods[call] : undefined;
      if (!method) throw new ValueError(`no such call: ${call}`);
      const result = await (method as (...a: unknown[]) => unknown)(...args);
      reply = { id, result: result === undefined ? null : result };
    } catch (error) {
      const kind = error instanceof ValueError ? "value" : error instanceof LinkConnectionError ? "connection" : "other";
      if (kind === "other") console.error(`portal: link call ${call} failed`, error);
      reply = { id, error: error instanceof Error ? error.message : String(error), type: kind };
    }
    if (this.#closed) return;
    try {
      this.#send(JSON.stringify(reply));
    } catch {
      // The link closed while answering; the other side already failed the call.
    }
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new LinkConnectionError("the link closed"));
    }
    this.#pending.clear();
  }
}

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

function toolMessage(row: MessageRow, call: CallInfo | undefined): Record<string, unknown> {
  const args = call?.args ?? {};
  return {
    role: "tool",
    name: call?.name ?? row.tool_name ?? "tool",
    context: toolContext(args),
    timestamp: row.timestamp,
    ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}),
    ...(Object.keys(args).length > 0 ? { args } : {}),
    result: (row.content ?? "").slice(0, RESULT_CHARS),
  };
}

/** A transcript in the portal's display shape: prompts, replies, and tool calls with results. */
export function projectThread(rows: readonly MessageRow[]): Record<string, unknown>[] {
  const calls = new Map<string, CallInfo>();
  const messages: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (row.role === "assistant" && row.tool_calls) collectCalls(row.tool_calls, calls);
    if (row.role === "tool") {
      messages.push(toolMessage(row, row.tool_call_id ? calls.get(row.tool_call_id) : undefined));
    } else if ((row.role === "user" || row.role === "assistant") && row.content?.trim()) {
      messages.push({
        role: row.role,
        text: row.content,
        row_id: row.id,
        timestamp: row.timestamp,
        ...(row.reasoning ? { reasoning: row.reasoning } : {}),
      });
    }
  }
  return messages;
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
    const base = this.#options.localUrl ?? readTrimmed(join(this.#portalDir, "local-url"));
    const token = this.#options.token ?? readTrimmed(join(this.#portalDir, "local-token"));
    if (!base || !token) return null;
    const url = new URL("/gateway", base.replace(/^http/, "ws"));
    url.searchParams.set("code", this.#options.code ?? readServerCode(this.#portalDir) ?? "auto");
    url.searchParams.set("backend", "bun");
    url.searchParams.set("home", this.runtime.profileHome("default"));
    const booted = this.#booted;
    url.searchParams.set("hermes_version", this.#options.version ?? booted.version);
    url.searchParams.set("hermes_build", this.#options.build ?? booted.build);
    return { url: url.toString(), token };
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
      this.#peer = new Peer(
        (frame) => ws.send(frame),
        this.methods(),
        this.#options.callTimeoutMs,
      );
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

  call(method: HubCall, ...args: unknown[]): Promise<unknown> {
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
    const next = previous.then(() =>
      this.call(method, ...args).then(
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
      ask: (_session, request) =>
        this.#inOrder(chat, "ask", chat, { id: request.id, method: request.method, params: request.params, private: request.private ?? {} }),
      finished: (_session, result) => this.#inOrder(chat, "turn_finished", chat, result.outcome),
    };
  }

  /** Posts a message into a portal thread outside a turn (cron, another platform); returns the chat. */
  async post(chat: string, text: string): Promise<string> {
    let target = chat || HOME_CHANNEL;
    let title: string | undefined = CHANNELS[target];
    if (target === NEW_THREAD) {
      target = randomUUID().replaceAll("-", "").slice(0, 16);
      title = (text.trim().split("\n")[0] || "new thread").slice(0, 80);
    }
    const session = await this.runtime.ensureChat("portal", target, { title });
    await this.runtime.store.appendMessage({ sessionId: session.id, role: "assistant", content: text });
    this.tell("outgoing", target, randomUUID().replaceAll("-", ""), text);
    this.tell("sessions_changed");
    return target;
  }

  async #portalSession(id: string): Promise<SessionRow | null> {
    const row = await this.runtime.store.getSession(id);
    return row && row.profile_name === this.runtime.profile ? row : null;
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

  #startTurn(chat: string, text: string, files: InboundFile[]): void {
    const profile = this.runtime.profile;
    void this.runtime
      .handleInbound({ platform: "portal", chatId: chat, text, files, profile, userId: "owner", displayName: "you" }, this.sinkFor(chat))
      .catch((error: unknown) => console.error(`portal: the turn in ${chat} failed`, error));
  }

  /** The backend the hub calls: every name in BACKEND_SYNC and BACKEND_ASYNC. */
  methods(): Record<BackendMethod, Method> {
    const rt = this.runtime;
    const store = rt.store;
    const db = store.db;

    const methods: Record<BackendMethod, Method> = {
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
      outside_sessions: async (source?: string | null, offset?: number) => {
        let q = db
          .selectFrom("sessions")
          .selectAll()
          .where("source", "not in", NOT_OUTSIDE)
          .where("profile_name", "=", rt.profile)
          .where("hidden", "=", 0);
        if (source) q = q.where("source", "=", source);
        const rows = await q
          .orderBy(sql`COALESCE(last_activity_at, started_at)`, "desc")
          .limit(OUTSIDE_PAGE)
          .offset(Math.max(0, Number(offset) || 0))
          .execute();
        const previews = await this.#previews(rows.map((r) => r.id));
        return rows.map((r) => ({
          id: r.id,
          title: r.title || previews.get(r.id) || "untitled",
          source: r.source,
          last_active: Number(r.last_activity_at ?? r.started_at) || 0,
        }));
      },
      thread: async (session: string) => {
        const row = await this.#portalSession(String(session));
        if (!row || row.source === "tool") return null;
        const messages = projectThread(await store.getMessages(row.id));
        return { title: row.title ?? "", messages, source: row.source };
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
      restart_work: () => ({ instance: String(process.pid), work: [] }),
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
      inbound: (chat: string, text: string, files?: PortalFile[] | null) => {
        const decoded = (files ?? []).map((f) => ({
          filename: String(f.filename),
          content_type: f.content_type,
          data: Buffer.from(String(f.data), "base64"),
        }));
        // Accepted here; the turn runs on and reports through the hub calls.
        this.#startTurn(String(chat), String(text ?? ""), decoded);
        return null;
      },
      resolve: (request: { id?: unknown }, result: unknown) => {
        const id = typeof request?.id === "string" ? request.id : "";
        if (!rt.resolveAsk(id, result)) throw new ValueError("That request is no longer open");
        return null;
      },
      set_session_model: (session: string, body: unknown) =>
        refusing(() => rt.facade.setSessionModel(rt.profile, String(session), body)),
    };
    return methods;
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
      use_reset: () => null,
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
      mcp_start_signin: unsupported("MCP sign-in"),
      mcp_signin: unsupported("MCP sign-in"),
      mcp_cancel_signin: unsupported("MCP sign-in"),
      mcp_oauth_callback: unsupported("MCP sign-in"),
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
    };
  }
}
