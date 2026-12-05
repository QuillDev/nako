/** The portal server's end of the link the agent dials (`portal/dashboard/portal/link.py`, `GatewayLink`).
 *
 * The server runs on its own; an agent dials in over one WebSocket on the loopback `/gateway`, the
 * way a bot connects to Discord. Either side calls the other's methods with the frames in the
 * agent's `Peer` (`agent/src/transports/portal-peer.ts`, shared, not copied); this end passes the
 * Python server's reading and writing of those frames, so what goes over the wire is unchanged.
 *
 * While no agent is connected, every call fails with "Nako is offline", except the reads the
 * server answers itself from the session store (`offline`).
 */
import type { Server, ServerWebSocket } from "bun";
import { timingSafeEqual } from "node:crypto";
import { LinkConnectionError, Peer, ValueError, type ErrorKind, type ReadFrame } from "../../../agent/src/transports/portal-peer.ts";
import { PyValueError, loads } from "../pyjson.ts";
import { json } from "../reply.ts";
import { PyFloat, StoreError, pyJson, pyStr, pyStrip, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import type { Hub, HubCall, Json } from "./api.ts";

export const GATEWAY_PATH = "/gateway";
/** The agents that can dial in, by their `?backend=` name; no name is the Python gateway. */
export const BACKENDS = ["python", "bun"] as const;
export type BackendName = (typeof BACKENDS)[number];
export const DEFAULT_BACKEND: BackendName = "python";
/** A message can carry 25 MiB of files, base64-encoded. */
export const MAX_FRAME = 80 * 1024 * 1024;
export const CALL_TIMEOUT_MS = 180_000;
/** aiohttp pings every 20 s and drops a link that misses the pong; Bun closes a socket silent this long. */
export const IDLE_TIMEOUT_S = 30;
/** Reads the server answers itself from the session store while no agent is connected. */
export const OFFLINE_READS = ["thread", "thread_page", "thread_status", "chat_of", "chats_of", "title_of", "session_of", "sessions_of", "search_sessions"] as const;
/** What the agent tells the hub. */
export const HUB_CALLS = ["turn_started", "turn_finished", "outgoing", "ask", "tool", "message_steered", "sync_turns", "sessions_changed", "secrets_changed", "providers_changed", "mcp_changed"] as const;

type Fn = (...args: unknown[]) => unknown;
/** A backend's version and build, as it named them dialling in, plus what it has queued or is retiring. */
export type Build = Record<string, unknown>;

/** What the link needs of the hub (api.ts): the calls the agent makes, and the frames every app gets. */
export type LinkHub = Pick<Hub, "broadcast" | "turnStarted" | "turnFinished" | "outgoing" | "ask" | "tool" | "messageSteered" | "syncTurns" | "secretsChanged" | "providersChanged" | "mcpChanged"> & {
  hermesBuild: Json;
  inboxes: Set<string> | null;
  connected: boolean;
};

/** The agent's call names (Python's) and the hub method each one runs. */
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

/** Python's TimeoutError: a call the agent didn't answer in time. It isn't a ConnectionError, so a
 * route gets a 500 for it, not "Nako is offline". */
export class LinkTimeoutError extends Error {
  override name = "TimeoutError";
}

/** How a method looked in Python, for the TypeError a call with the wrong arguments got. */
type Signature = { module: string; qual: string; params: string[]; required: number; self: boolean };
const hub = (qual: string, params: string[], required = params.length): Signature => ({ module: "portal.hub", qual: `Hub.${qual}`, params, required, self: true });
const SIGNATURES: Record<string, Signature> = {
  turn_started: hub("turn_started", ["chat"]),
  turn_finished: hub("turn_finished", ["chat", "outcome"]),
  outgoing: hub("outgoing", ["chat", "message_id", "text"]),
  ask: hub("ask", ["chat", "request"]),
  tool: hub("tool", ["session", "call_id", "name", "context", "state"]),
  message_steered: hub("message_steered", ["chat", "message_id", "row_id"], 2),
  sync_turns: hub("sync_turns", ["turns"]),
  secrets_changed: hub("secrets_changed", []),
  providers_changed: hub("providers_changed", []),
  mcp_changed: hub("mcp_changed", []),
  sessions_changed: { module: "portal.link", qual: "GatewayLink._methods.<locals>.sessions_changed", params: [], required: 0, self: false },
  release_queued: { module: "portal.link", qual: "GatewayLink.handle.<locals>.release_queued", params: ["version"], required: 1, self: false },
};

const isMap = (value: unknown): value is Map<string, unknown> => value instanceof Map;

/** `method(*(frame.get("args") or []))` as Python ran it: a dict spreads its keys, a str its
 * characters, and anything else that isn't iterable, or the wrong count, is a TypeError. */
function pythonArgs(name: string, raw: unknown): unknown[] {
  const sig = SIGNATURES[name];
  let args: unknown[];
  if (!pyTruthy(raw)) args = [];
  else if (Array.isArray(raw)) args = raw;
  else if (typeof raw === "string") args = Array.from(raw);
  else if (isMap(raw)) args = [...raw.keys()];
  else {
    const type = typeof raw === "boolean" ? "bool" : raw instanceof PyFloat || (typeof raw === "number" && !Number.isInteger(raw)) ? "float" : "int";
    throw new Error(`${sig ? `${sig.module}.${sig.qual}` : name}() argument after * must be an iterable, not ${type}`);
  }
  if (!sig) return args;
  const self = sig.self ? 1 : 0;
  const most = sig.params.length + self, least = sig.required + self, given = args.length + self;
  if (given > most) {
    const takes = least === most ? `${most} positional argument${most === 1 ? "" : "s"}` : `from ${least} to ${most} positional arguments`;
    throw new Error(`${sig.qual}() takes ${takes} but ${given} ${given === 1 ? "was" : "were"} given`);
  }
  const missing = sig.params.slice(args.length, sig.required).map((p) => `'${p}'`);
  if (missing.length) {
    const list = missing.length === 1 ? missing[0] : missing.length === 2 ? missing.join(" and ") : `${missing.slice(0, -1).join(", ")}, and ${missing.at(-1)}`;
    throw new Error(`${sig.qual}() missing ${missing.length} required positional argument${missing.length === 1 ? "" : "s"}: ${list}`);
  }
  return args;
}

/** A frame as Python's `Peer.run` read it. */
function readPython(text: string): ReadFrame | null {
  let frame: unknown;
  try {
    // pyjson's reader: the store's chokes on a long string (a 30 MiB transcript row).
    frame = loads(text, true);
  } catch {
    return null;
  }
  if (!isMap(frame)) return null;
  if (frame.has("call")) return { kind: "call", id: frame.get("id") ?? null, call: pyStr(frame.get("call")), args: frame.get("args") ?? null };
  const id = frame.get("id") ?? null;
  // `self.pending.get(id)` with a list or dict id raised out of the read loop and dropped the link.
  if (Array.isArray(id) || isMap(id)) return { kind: "broken" };
  if (!frame.has("error")) return { kind: "answer", id, result: frame.get("result") ?? null };
  const error = frame.get("error");
  return { kind: "answer", id, result: null, error: { message: pyStr(pyTruthy(error) ? error : "the other side failed"), type: frame.get("type") ?? null } };
}

function pythonKind(error: unknown): ErrorKind {
  if (error instanceof ValueError || error instanceof PyValueError || (error instanceof StoreError && error.badRequest)) return "value";
  return error instanceof LinkConnectionError ? "connection" : "other";
}

/** `str(Path(raw))`: repeated and trailing slashes and `.` parts go; a leading `//` stays. */
function posixPath(raw: string) {
  const root = raw.startsWith("//") && !raw.startsWith("///") ? "//" : raw.startsWith("/") ? "/" : "";
  return root + raw.split("/").filter((part) => part && part !== ".").join("/") || root || ".";
}

/** The local app's token check: every call carries the token from a 0600 file only this account reads. */
export function localTokenOk(request: Request, token: string) {
  const got = Buffer.from(request.headers.get("Authorization") ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
export const badToken = () => json({ error: "bad token" }, 401);

/** aiohttp's answer to a request on a WebSocket route that isn't a WebSocket handshake. */
export function handshakeRefusal(request: Request): Response | null {
  const text = (body: string) => new Response(body, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const upgrade = request.headers.get("Upgrade");
  if ((upgrade ?? "").trim().toLowerCase() !== "websocket") return text(`No WebSocket UPGRADE hdr: ${upgrade ?? "None"}\n Can "Upgrade" only to "WebSocket".`);
  const connection = request.headers.get("Connection");
  if (!(connection ?? "").split(",").some((token) => token.trim().toLowerCase() === "upgrade")) return text(`No CONNECTION upgrade hdr: ${connection ?? "None"}`);
  const version = request.headers.get("Sec-WebSocket-Version") ?? "";
  if (!["13", "8", "7"].includes(version)) return text(`Unsupported version: ${version}`);
  const key = request.headers.get("Sec-WebSocket-Key");
  const bytes = key ? Buffer.from(key, "base64") : null;
  if (!key || bytes?.length !== 16) return text(`Handshake error: ${key === null ? "None" : `'${key}'`}`);
  return null;
}

/** One agent's socket, from the handshake to its close. */
export type GatewaySocket = {
  kind: "gateway";
  name: BackendName;
  params: URLSearchParams;
  peer?: Peer;
  /** Frames that came in before the old link of the same name finished closing. */
  held?: string[];
  closed: Promise<void>;
  markClosed: () => void;
};

type Entry = { ws: ServerWebSocket<GatewaySocket>; peer: Peer };

export type GatewayLinkOptions = {
  store?: Store | null;
  defaultHome?: string | null;
  /** Runs each time the hub's backend connects, moves or goes away. */
  onChange?: ((connected: boolean) => Promise<void> | void) | null;
  /** A Python gateway on other code dialled in: this server should hand over to a fresh one. */
  onStale?: (() => void) | null;
  callTimeoutMs?: number;
  maxFrame?: number;
  /** Call ids (Python's `secrets.token_hex(8)`). */
  newId?: () => string;
  /** What a call the agent never answered fails with (Python's TimeoutError by default). */
  timedOut?: (method: string) => Error;
};

/**
 * The server's end of the link, and the hub's backend.
 *
 * More than one agent can dial in at once, each naming itself with `?backend=`. The hub's calls go
 * to the active one, the owner's pick (kept in the store) while it's connected, else whichever is.
 * Every connected agent's hub calls arrive, so a turn started on one still finishes after a switch.
 * A Python gateway running other code is told 409 and `onStale` runs; other backends never are.
 */
export class GatewayLink {
  readonly code: string | null;
  readonly store: Store | null;
  readonly defaultHome: string | null;
  onChange: GatewayLinkOptions["onChange"];
  onStale: GatewayLinkOptions["onStale"];
  /** The session-store reader for the offline reads (`offline.Offline`'s calls). */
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

  /** The active backend's home directory (for direct read-only state.db readers), or the default home. */
  get activeHome(): string | null {
    return this.homes.get(this.routed ?? this.active) ?? this.defaultHome;
  }

  /** Become the hub's backend: its calls go over this link from now on. */
  serve(hub: LinkHub & { backend?: unknown }) {
    this.hub = hub;
    // `inbound` is the one call that encodes first (Python's `GatewayLink.inbound`): files go as base64.
    hub.backend = (method: string, ...args: unknown[]) =>
      method === "inbound" ? this.inbound(...(args as Parameters<GatewayLink["inbound"]>)) : this.call(method, ...args);
    hub.connected = false;
    return this;
  }

  /** The backend the hub's calls go to now, or null with nothing connected. */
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
      backends: BACKENDS.map((name) => {
        return { id: name, connected: this.peers.has(name), ...this.builds.get(name) };
      }),
    };
  }

  /** Send the hub's calls to another connected backend, and tell every app to reload. */
  async setActiveBackend(name: unknown) {
    if (!(BACKENDS as readonly unknown[]).includes(name)) throw new ValueError(`unknown backend: ${pyStr(name)}`);
    const backend = name as BackendName;
    if (!this.peers.has(backend)) throw new ValueError(`${backend} isn't connected`);
    const before = this.routed;
    this.active = backend;
    this.store?.setMeta("backend", backend);
    await this.#rerouted(before, true);
    return this.backendState();
  }

  /** Tell the hub when its backend moved; `alive` says the one it left still runs. */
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

  /** GET /gateway on the loopback app, after its token check (`localTokenOk`). */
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

  /** The WebSocket handlers for the sockets `handle` upgraded. */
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
      if (typeof version === "string" && version) build.queued = version;
      else if (isMap(version) && Array.isArray(version.get("retiring"))) {
        for (const key of ["version", "build"]) if (!version.has(key)) throw new Error(`'${key}'`);
        Object.assign(build, { version: version.get("version"), build: version.get("build"), retiring: version.get("retiring") });
        delete build.queued;
      } else return null;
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
      encode: pyJson,
      read: readPython,
      invoke: (method, call, args) => method(...(pythonArgs(call, args) as never[])),
      errorKind: pythonKind,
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
    const home = pyStrip(params.get("home") ?? "");
    if (home) this.homes.set(name, posixPath(home));
    if (old) {
      old.ws.close(1000);
      await Promise.race([old.ws.data.closed, Bun.sleep(10_000)]);
    }
    console.info(`portal: ${name} backend connected`);
    // The same backend dialling again is a reconnect: the hub hears it connected again.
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

  /** A call to the active backend, or an offline read from the session store with none connected. */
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
      // The agent's refusal is Python's ValueError: the routes answer it 400 with its message.
      if (error instanceof ValueError) throw new PyValueError(error.message);
      throw error;
    }
  }

  /** A message from the person, as the agent sees it; files go as base64. The trailing arguments
   * are only sent when given, so an agent from before them still takes the call. */
  inbound(chat: unknown, text: unknown, files: Array<Map<string, unknown> | Record<string, unknown>>, clientId: unknown = null, sender: unknown = null) {
    const encoded = files.map((file) => {
      const copy = new Map(file instanceof Map ? file : Object.entries(file));
      copy.set("data", Buffer.from(copy.get("data") as Uint8Array).toString("base64"));
      return copy;
    });
    if (sender !== null) return this.call("inbound", chat, text, encoded, clientId, sender);
    if (clientId !== null) return this.call("inbound", chat, text, encoded, clientId);
    return this.call("inbound", chat, text, encoded);
  }
}
