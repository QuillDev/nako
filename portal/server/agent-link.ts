/**
 * The agent, called from native routes. The agent dials Python's loopback `/gateway` and the front
 * relays that socket; a call here goes onto the same socket with an id Python never makes, and its
 * answer is kept here instead of reaching Python. Everything else passes through untouched.
 */
import { LinkConnectionError } from "../../agent/src/transports/portal-peer.ts";
import { loads, PyValueError } from "./pyjson.ts";
import { PyTimeoutError } from "./reply.ts";
import { pyJson, pyStr, pyTruthy } from "./store/python.ts";

export type AgentCall = (method: string, ...args: unknown[]) => Promise<unknown>;

// link.py: the agents that can dial in, by `?backend=` name; no name is the Python gateway.
const BACKENDS = ["python", "bun"];
const DEFAULT_BACKEND = "python";
export const CALL_TIMEOUT_MS = 180_000;
// Python's call ids are 16 hex characters, so none starts with this.
const PREFIX = "tap-";
// An answer to one of ours, as Python's json.dumps or JS's JSON.stringify writes it: id first.
const OURS = /^\{\s*"id"\s*:\s*"tap-/;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
/** One relayed agent socket. */
export type Agent = { name: string; send: (frame: string) => number; pending: Map<string, Pending> };

function failure(frame: Map<string, unknown>) {
  const raw = frame.get("error");
  const message = pyTruthy(raw) ? pyStr(raw) : "the other side failed";
  const kind = frame.get("type");
  return kind === "value" ? new PyValueError(message) : kind === "connection" ? new LinkConnectionError(message) : new Error(message);
}

export class AgentLink {
  readonly #agents = new Map<string, Agent>();
  #next = 0;

  /** `active` reads the owner's backend pick (the store's `meta` "backend"), as GatewayLink keeps it. */
  constructor(private readonly active: () => unknown, private readonly timeoutMs = CALL_TIMEOUT_MS) {}

  /** An agent's relayed `/gateway` socket opened (Python accepted it); the newest of a name replaces the last. */
  connected(query: URLSearchParams, send: (frame: string) => number): Agent {
    const agent: Agent = { name: query.get("backend") || DEFAULT_BACKEND, send, pending: new Map() };
    this.#agents.set(agent.name, agent);
    return agent;
  }

  /** A frame from the agent; true when it answered a call made here, so it doesn't go on to Python. */
  received(agent: Agent, data: string | Buffer): boolean {
    if (typeof data !== "string" || !OURS.test(data.slice(0, 64))) return false;
    let frame;
    try {
      frame = loads(data, true);
    } catch {
      return true;
    }
    if (!(frame instanceof Map) || frame.has("call")) return !(frame instanceof Map);
    const id = frame.get("id") as string;
    const pending = agent.pending.get(id);
    if (!pending) return true;
    agent.pending.delete(id);
    clearTimeout(pending.timer);
    if (frame.has("error")) pending.reject(failure(frame));
    else pending.resolve(frame.get("result") ?? null);
    return true;
  }

  /** The socket closed: calls still waiting on it fail as the link closing. */
  closed(agent: Agent) {
    if (this.#agents.get(agent.name) === agent) this.#agents.delete(agent.name);
    for (const pending of agent.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new LinkConnectionError("the link closed"));
    }
    agent.pending.clear();
  }

  /** GatewayLink.routed: the owner's pick while it's connected, else the first connected in BACKENDS order. */
  #routed() {
    const pick = this.active();
    const active = typeof pick === "string" && BACKENDS.includes(pick) ? pick : DEFAULT_BACKEND;
    const name = this.#agents.has(active) ? active : BACKENDS.find((n) => this.#agents.has(n));
    return name === undefined ? undefined : this.#agents.get(name);
  }

  get online(): boolean {
    return this.#routed() !== undefined;
  }

  call: AgentCall = (method, ...args) => {
    const agent = this.#routed();
    if (!agent) return Promise.reject(new LinkConnectionError("Nako is offline"));
    const id = `${PREFIX}${(++this.#next).toString(16)}`;
    return new Promise((resolve, reject) => {
      // Python's wait_for raises TimeoutError, which only aiohttp itself answers (504).
      const timer = setTimeout(() => {
        agent.pending.delete(id);
        reject(new PyTimeoutError(`${method} timed out`));
      }, this.timeoutMs);
      agent.pending.set(id, { resolve, reject, timer });
      let sent = 0;
      try {
        sent = agent.send(pyJson({ id, call: method, args }));
      } catch {
        sent = 0;
      }
      if (sent === 0) {
        clearTimeout(timer);
        agent.pending.delete(id);
        reject(new LinkConnectionError("the link closed"));
      }
    });
  };
}
