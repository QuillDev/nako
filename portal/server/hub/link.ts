/**
 * The portal server's end of the WebSocket RPC link that the agent dials on loopback `/gateway`.
 * While no agent is connected, calls fail with LinkConnectionError except reads served from `offline`.
 */
import type { Server, ServerWebSocket } from "bun";
import { timingSafeEqual } from "node:crypto";
import { LinkConnectionError, Peer, ValueError, type ErrorKind } from "../../../agent/src/transports/portal-peer.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { json } from "../reply.ts";
import type { Store } from "../store/store.ts";
import type { Hub, HubCall, Json } from "./api.ts";

export const GATEWAY_PATH = "/gateway";
export const BACKENDS = ["python", "bun"] as const;
export type BackendName = (typeof BACKENDS)[number];
export const DEFAULT_BACKEND: BackendName = "python";
export const MAX_FRAME = 80 * 1024 * 1024;
export const CALL_TIMEOUT_MS = 180_000;
export const IDLE_TIMEOUT_S = 30;
export const OFFLINE_READS = ["thread", "thread_page", "thread_status", "chat_of", "chats_of", "title_of", "session_of", "sessions_of", "search_sessions"] as const;
export const HUB_CALLS = ["turn_started", "turn_finished", "outgoing", "ask", "tool", "message_steered", "sync_turns", "sessions_changed", "secrets_changed", "providers_changed", "mcp_changed"] as const;

type Fn = (...args: unknown[]) => unknown;
export type Build = Record<string, unknown>;

export type LinkHub = Pick<Hub, "broadcast" | "turnStarted" | "turnFinished" | "outgoing" | "ask" | "tool" | "messageSteered" | "syncTurns" | "secretsChanged" | "providersChanged" | "mcpChanged"> & {
  hermesBuild: Json;
  inboxes: Set<string> | null;
  connected: boolean;
};

const HUB_METHODS = {
  turn_started: "turnStarted",
  turn_finished: "turnFinished",
  outgoing: "outgoing",
  ask: "ask",
  tool: "tool",
  message_steered: "messageSteered",
  sync_turns: "syncTurns",
  secrets_changed: "secretsChanged",
  providers_changed: "providersChanged",
  mcp_changed: "mcpChanged",
} as const satisfies Record<Exclude<HubCall, "sessions_changed">, keyof LinkHub>;

export type OfflineReader = Partial<Record<(typeof OFFLINE_READS)[number], Fn>>;

export class LinkTimeoutError extends Error {
  override name = "TimeoutError";
}

function classifyError(error: unknown): ErrorKind {
  if (error instanceof ValueError || error instanceof BadRequestError) return "value";
  return error instanceof LinkConnectionError ? "connection" : "other";
}

function normalizePosixPath(raw: string) {
  const root = raw.startsWith("//") && !raw.startsWith("///") ? "//" : raw.startsWith("/") ? "/" : "";
  return root + raw.split("/").filter((part) => part && part !== ".").join("/") || root || ".";
}

export function localTokenOk(request: Request, token: string) {
  const got = Buffer.from(request.headers.get("Authorization") ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
export const badToken = () => json({ error: "bad token" }, 401);

export function handshakeRefusal(request: Request): Response | null {
  const text = (body: string) => new Response(body, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const upgrade = request.headers.get("Upgrade");
  if ((upgrade ?? "").trim().toLowerCase() !== "websocket") return text(`Missing WebSocket Upgrade header`);
  const connection = request.headers.get("Connection");
  if (!(connection ?? "").split(",").some((token) => token.trim().toLowerCase() === "upgrade")) return text(`Missing Connection: Upgrade header`);
  const version = request.headers.get("Sec-WebSocket-Version") ?? "";
  if (!["13", "8", "7"].includes(version)) return text(`Unsupported WebSocket version: ${version}`);
  const key = request.headers.get("Sec-WebSocket-Key");
  const bytes = key ? Buffer.from(key, "base64") : null;
  if (!key || bytes?.length !== 16) return text(`Invalid Sec-WebSocket-Key`);
  return null;
}

export type GatewaySocket = {
  kind: "gateway";
  name: BackendName;
  params: URLSearchParams;
  peer?: Peer;
  held?: string[];
  closed: Promise<void>;
  markClosed: () => void;
};

type Entry = { ws: ServerWebSocket<GatewaySocket>; peer: Peer };

export type GatewayLinkOptions = {
  store?: Store | null;
  defaultHome?: string | null;
  onChange?: ((connected: boolean) => Promise<void> | void) | null;
  onStale?: (() => void) | null;
  callTimeoutMs?: number;
  maxFrame?: number;
  newId?: () => string;
  timedOut?: (method: string) => Error;
};

export class GatewayLink {
  readonly code: string | null;
  readonly store: Store | null;
  readonly defaultHome: string | null;
  onChange: GatewayLinkOptions["onChange"];
  onStale: GatewayLinkOptions["onStale"];
  offline: OfflineReader | null = null;
  hub: LinkHub | null = null;
  readonly peers = new Map<BackendName, Entry>();
  readonly builds = new Map<BackendName, Build | null>();
  readonly homes = new Map<BackendName, string>();
  active: BackendName;
  readonly #callTimeoutMs: number;
  readonly #maxFrame: number;
  readonly #newId: (() => string) | undefined;
  readonly #timedOut: (method: string) => Error;

  constructor(code: string | null, options: GatewayLinkOptions = {}) {
    this.code = code;
    this.store = options.store ?? null;
    this.defaultHome = options.defaultHome ?? null;
    this.onChange = options.onChange ?? null;
    this.onStale = options.onStale ?? null;
    this.#callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.#maxFrame = options.maxFrame ?? MAX_FRAME;
    this.#newId = options.newId;
    this.#timedOut = options.timedOut ?? (() => new LinkTimeoutError(""));
    const saved = this.store ? this.store.meta("backend", DEFAULT_BACKEND) : DEFAULT_BACKEND;
    this.active = (BACKENDS as readonly unknown[]).includes(saved) ? (saved as BackendName) : DEFAULT_BACKEND;
  }

  get activeHome(): string | null {
    return this.homes.get(this.routed ?? this.active) ?? this.defaultHome;
  }

  serve(hub: LinkHub & { backend?: unknown }) {
    this.hub = hub;
    hub.backend = (method: string, ...args: unknown[]) =>
      method === "inbound" ? this.inbound(...(args as Parameters<GatewayLink["inbound"]>)) : this.call(method, ...args);
    hub.connected = false;
    return this;
  }

  get routed(): BackendName | null {
    if (this.peers.has(this.active)) return this.active;
    return BACKENDS.find((name) => this.peers.has(name)) ?? null;
  }

  get connected() {
    return this.routed !== null;
  }

  backendState() {
    return {
      active: this.routed ?? this.active,
      backends: BACKENDS.map((name) => ({ id: name, connected: this.peers.has(name), ...this.builds.get(name) })),
    };
  }

  async setActiveBackend(name: unknown) {
    if (!(BACKENDS as readonly unknown[]).includes(name)) throw new BadRequestError(`unknown backend: ${String(name)}`);
    const backend = name as BackendName;
    if (!this.peers.has(backend)) throw new BadRequestError(`${backend} isn't connected`);
    const before = this.routed;
    this.active = backend;
    this.store?.setMeta("backend", backend);
    await this.#rerouted(before, true);
    return this.backendState();
  }

  async #rerouted(before: BackendName | null, alive: boolean) {
    const hub = this.#hub();
    const now = this.routed;
    hub.hermesBuild = now ? ((this.builds.get(now) ?? null) as Json) : null;
    if (now !== before) {
      if (before !== null && !alive) await this.#changed(false);
      if (now !== null) {
        hub.inboxes = null;
        await this.#changed(true);
      }
    }
    await hub.broadcast({ kind: "backend.changed", ...(this.backendState() as Record<string, Json>) });
    if (now !== before && now !== null) await hub.broadcast({ kind: "sessions.changed" });
  }

  async #changed(connected: boolean) {
    if (!this.onChange) return;
    try {
      await this.onChange(connected);
    } catch (error) {
      console.error(`portal: handling the gateway ${connected ? "connecting" : "leaving"} failed`, error);
    }
  }

  #hub(): LinkHub {
    if (!this.hub) throw new Error("GatewayLink.serve(hub) first");
    return this.hub;
  }

  handle(request: Request, server: Server<GatewaySocket>): Response | undefined {
    const params = new URL(request.url).searchParams;
    const name = params.get("backend") || DEFAULT_BACKEND;
    if (!(BACKENDS as readonly string[]).includes(name)) return json({ error: `unknown backend: ${name}` }, 400);
    if (name === DEFAULT_BACKEND && params.get("code") !== this.code) {
      console.info("portal: a gateway with other code connected; handing over to a fresh server");
      const onStale = this.onStale;
      if (onStale) setTimeout(onStale, 200);
      return json({ error: "restart", code: this.code }, 409);
    }
    const refused = handshakeRefusal(request);
    if (refused) return refused;
    let markClosed = () => {};
    const closed = new Promise<void>((resolve) => (markClosed = resolve));
    const data: GatewaySocket = { kind: "gateway", name: name as BackendName, params, closed, markClosed };
    if (server.upgrade(request, { data })) return undefined;
    return new Response("Handshake error", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  readonly websocket = {
    maxPayloadLength: Math.max(MAX_FRAME, 128 * 1024 * 1024),
    idleTimeout: IDLE_TIMEOUT_S,
    open: (ws: ServerWebSocket<GatewaySocket>) => void this.#open(ws),
    message: (ws: ServerWebSocket<GatewaySocket>, message: string | Buffer) => this.#message(ws, message),
    close: (ws: ServerWebSocket<GatewaySocket>) => void this.#close(ws),
  };

  async #open(ws: ServerWebSocket<GatewaySocket>) {
    const { name, params } = ws.data;
    ws.data.held = [];
    let entry: Entry;
    const releaseQueued = async (version: unknown) => {
      const build = this.builds.get(name);
      if (this.peers.get(name) !== entry || !build) return null;
      if (typeof version === "string" && version) {
        build.queued = version;
      } else if (isRecord(version) && Array.isArray(version.retiring)) {
        if (!Object.hasOwn(version, "version") || !Object.hasOwn(version, "build")) throw new BadRequestError("missing version or build");
        Object.assign(build, { version: version.version, build: version.build, retiring: version.retiring });
        delete build.queued;
      } else {
        return null;
      }
      if (this.routed === name) {
        this.#hub().hermesBuild = build as Json;
        await this.#hub().broadcast({ kind: "agent.build", hermes: build as Json });
      }
      return null;
    };
    const peer = new Peer((frame) => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("closed");
      ws.send(frame);
    }, { ...this.#methods(), release_queued: releaseQueued }, this.#callTimeoutMs, {
      errorKind: classifyError,
      newId: this.#newId,
      timedOut: this.#timedOut,
      onBroken: () => ws.terminate(),
    });
    entry = { ws, peer };
    ws.data.peer = peer;
    const before = this.routed;
    const old = this.peers.get(name);
    this.peers.set(name, entry);
    const version = params.get("hermes_version"), build = params.get("hermes_build");
    this.builds.set(name, version && build ? { version, build } : null);
    const home = (params.get("home") ?? "").trim();
    if (home) this.homes.set(name, normalizePosixPath(home));
    if (old) {
      old.ws.close(1000);
      await Promise.race([old.ws.data.closed, Bun.sleep(10_000)]);
    }
    console.info(`portal: ${name} backend connected`);
    void this.#rerouted(old && before === name ? null : before, true);
    const held = ws.data.held;
    ws.data.held = undefined;
    for (const text of held) peer.receive(text);
  }

  #message(ws: ServerWebSocket<GatewaySocket>, message: string | Buffer) {
    if (Buffer.byteLength(message) >= this.#maxFrame) {
      ws.close(1009);
      return;
    }
    if (typeof message !== "string") return;
    if (ws.data.held) ws.data.held.push(message);
    else ws.data.peer?.receive(message);
  }

  async #close(ws: ServerWebSocket<GatewaySocket>) {
    const { name, peer } = ws.data;
    ws.data.markClosed();
    peer?.close();
    const entry = this.peers.get(name);
    if (!entry || entry.ws !== ws) return;
    const before = this.routed;
    this.peers.delete(name);
    this.builds.delete(name);
    console.info(`portal: ${name} backend went away`);
    await this.#rerouted(before, before !== name);
  }

  #methods(): Record<string, Fn> {
    const hub = this.#hub();
    const methods: Record<string, Fn> = {};
    for (const [name, method] of Object.entries(HUB_METHODS)) methods[name] = (...args) => (hub[method] as Fn)(...args);
    methods.sessions_changed = () => hub.broadcast({ kind: "sessions.changed" });
    return methods;
  }

  async call(method: string, ...args: unknown[]): Promise<unknown> {
    const routed = this.routed;
    const entry = routed ? this.peers.get(routed) : undefined;
    if (!entry) {
      const read = this.offline && (OFFLINE_READS as readonly string[]).includes(method) ? this.offline[method as (typeof OFFLINE_READS)[number]] : undefined;
      if (read) return read(...args);
      throw new LinkConnectionError("Nako is offline");
    }
    try {
      return await entry.peer.call(method, ...args);
    } catch (error) {
      if (error instanceof ValueError) throw new BadRequestError(error.message);
      throw error;
    }
  }

  inbound(chat: unknown, text: unknown, files: Array<Record<string, unknown>>, clientId: unknown = null, sender: unknown = null) {
    const encoded = files.map((file) => ({
      ...file,
      data: Buffer.from(file.data as Uint8Array).toString("base64"),
    }));
    if (sender !== null) return this.call("inbound", chat, text, encoded, clientId, sender);
    if (clientId !== null) return this.call("inbound", chat, text, encoded, clientId);
    return this.call("inbound", chat, text, encoded);
  }
}
