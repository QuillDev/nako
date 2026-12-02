// Owner-initiated local restart: what the restart screen shows while the agent hands over. The portal,
// not a chat turn, owns the durable plan. A port of portal/dashboard/portal/restart_panel.py; the
// lifecycle hook is here (start/stop of the watchdog) but no route uses it yet.
import { typeName } from "../prs/py.ts";
import { isDict, pyEq, pyGet, pyItem, pyIter, pyTruthy, PyFloat, StoreError } from "../store/python.ts";
import { PyError } from "./py.ts";

export const PLAN_KEY = "gateway_restart_plan";
export const RECONNECT_TIMEOUT = 30;
export const RECONNECT_POLL = 0.25;
export const RESTART_TIMEOUT = 300;
export const WATCH_EVERY = 1;
export const RESTART_FAILED = "A new gateway did not reconnect within five minutes. Check the gateway before retrying.";

type Plan = Map<string, unknown>;
export type Backend = {
  restart_work(): Promise<unknown>;
  restart_thread(row: unknown, resume: boolean | "check"): Promise<unknown>;
  gateway_handoff(): Promise<unknown>;
};
export type PanelPortal = {
  store: { meta(key: string, fallback?: unknown): unknown; setMeta(key: string, value: unknown): void };
  hub: { connected: unknown; backend: Backend };
  ops: { running(): boolean; start(kind: string): Promise<unknown> } | null;
};
export type PanelClock = { now?: () => number; monotonic?: () => number; sleep?: (seconds: number) => Promise<void> };

const isConnectionError = (error: unknown) => error instanceof PyError && error.type === "ConnectionError";

/** `value.get(key)`: only a dict has it. */
function get(value: unknown, key: string): unknown {
  if (!isDict(value)) throw new PyError("AttributeError", `'${typeName(value)}' object has no attribute 'get'`);
  return pyGet(value, key);
}

/** `value in (a, b, ...)` for a tuple of strings. */
const among = (value: unknown, options: string[]) => options.some(o => pyEq(value, o));

/** A dict key that must be hashable, as Python checks it. */
function hashable(key: unknown): unknown {
  if (Array.isArray(key) || isDict(key)) throw new PyError("TypeError", `unhashable type: '${typeName(key)}'`);
  return key;
}

/** `key in d` for a dict whose keys came from JSON (str) or a live row (any hashable). */
function hasKey(d: unknown, key: unknown): boolean {
  if (!(d instanceof Map)) {
    if (isDict(d)) return Object.hasOwn(d, String(key));
    throw new PyError("TypeError", `argument of type '${typeName(d)}' is not a container or iterable`);
  }
  hashable(key);
  return [...d.keys()].some(k => pyEq(k, key) && (typeof k === "string") === (typeof key === "string"));
}

function setKey(d: unknown, key: unknown, value: unknown) {
  if (!(d instanceof Map)) throw new PyError("TypeError", `'${typeName(d)}' object does not support item assignment`);
  hashable(key);
  const existing = [...d.keys()].find(k => pyEq(k, key) && (typeof k === "string") === (typeof key === "string"));
  d.set(existing === undefined ? key : existing, value);
}

function values(d: unknown): unknown[] {
  if (d instanceof Map) return [...d.values()];
  throw new PyError("AttributeError", `'${typeName(d)}' object has no attribute 'values'`);
}

const toNumber = (v: unknown) => {
  if (v instanceof PyFloat) return v.value;
  if (typeof v === "number" || typeof v === "boolean") return Number(v);
  throw new PyError("TypeError", `unsupported operand type(s) for -: 'float' and '${typeName(v)}'`);
};

const float = (x: number) => (Number.isInteger(x) ? new PyFloat(x) : x);

export class RestartPanel {
  readonly portal: PanelPortal;
  readonly now: () => number;
  readonly monotonic: () => number;
  readonly sleep: (seconds: number) => Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private watching: { stopped: boolean; done: Promise<void> } | null = null;

  constructor(portal: PanelPortal, { now = () => Date.now() / 1000, monotonic = () => performance.now() / 1000, sleep = s => Bun.sleep(s * 1000) }: PanelClock = {}) {
    this.portal = portal;
    this.now = now;
    this.monotonic = monotonic;
    this.sleep = sleep;
  }

  /** async with self.lock */
  private locked<T>(body: () => Promise<T>): Promise<T> {
    const next = this.queue.then(body, body);
    this.queue = next.catch(() => {});
    return next;
  }

  plan(): Plan {
    return this.portal.store.meta(PLAN_KEY, new Map<string, unknown>([["phase", "idle"], ["threads", new Map()]])) as Plan;
  }

  save(plan: unknown) {
    this.portal.store.setMeta(PLAN_KEY, plan);
  }

  /** The app's lifecycle hook: runs the watchdog until the returned stop is awaited. */
  lifecycle(): () => Promise<void> {
    const state = { stopped: false, done: Promise.resolve() };
    // Started on the next tick, as asyncio.create_task schedules it.
    state.done = Promise.resolve().then(() => this.watch(() => state.stopped)).catch(() => {});
    this.watching = state;
    return async () => {
      state.stopped = true;
      await state.done;
      if (this.watching === state) this.watching = null;
    };
  }

  async snapshot(): Promise<unknown> {
    if (!pyTruthy(this.portal.hub.connected)) return null;
    return this.portal.hub.backend.restart_work();
  }

  /** The new gateway's work once it has linked back, or null if it never does. */
  async reconnected(timeout = RECONNECT_TIMEOUT): Promise<unknown> {
    const deadline = this.monotonic() + timeout;
    while (this.monotonic() < deadline) {
      try {
        const live = await this.snapshot();
        if (live !== null && live !== undefined) return live;
      } catch (error) {
        if (!isConnectionError(error)) throw error;
      }
      await this.sleep(RECONNECT_POLL);
    }
    return null;
  }

  request(body: unknown): Promise<Plan> {
    return this.locked(async () => {
      let plan = this.plan();
      let live = await this.snapshot();
      if (this.portal.ops === null && !(pyTruthy(live) && pyTruthy(get(live, "rolling")))) {
        throw new PyError("ValueError", "Gateway management is not available here");
      }
      if (body !== null && body !== undefined) {
        if (!isDict(body)) throw new PyError("ValueError", "Invalid action");
        const action = pyGet(body, "action");
        if (pyEq(action, "start") && pyTruthy(live) && pyTruthy(get(live, "rolling"))) {
          try {
            await this.portal.hub.backend.gateway_handoff();
          } catch (error) {
            // The old gateway drops its link once the new one serves, often before it answers.
            if (!isConnectionError(error)) throw error;
          }
          live = await this.reconnected();
          plan = new Map<string, unknown>([["phase", "done"], ["threads", new Map()]]);
        } else if (pyEq(action, "start") && among(pyItem(plan, "phase"), ["idle", "done", "failed"]) && pyTruthy(live)) {
          if (this.portal.ops!.running()) throw new PyError("ValueError", "Another machine job is running");
          plan = new Map<string, unknown>([["phase", "waiting"], ["instance", pyItem(live, "instance")], ["threads", new Map()]]);
        } else if (pyEq(action, "cancel") && pyEq(pyItem(plan, "phase"), "waiting") && !pyTruthy(pyItem(plan, "threads"))) {
          plan = new Map<string, unknown>([["phase", "idle"], ["threads", new Map()]]);
        } else if (among(action, ["pause", "pause-all"]) && pyEq(pyItem(plan, "phase"), "waiting") && pyTruthy(live)) {
          const rows = pyIter(pyItem(live, "work")).filter(r => pyTruthy(get(r, "turn"))
            && (pyEq(action, "pause-all") || pyEq(pyItem(r, "turn"), pyGet(body, "turn"))));
          if (!rows.length) throw new PyError("ValueError", "That turn is no longer active");
          for (const row of rows) {
            const turn = pyItem(row, "turn");
            if (hasKey(pyItem(plan, "threads"), turn)) continue;
            const record = new Map<string, unknown>(row instanceof Map ? row : Object.entries(row as object));
            record.set("status", "Needs review");
            setKey(pyItem(plan, "threads"), turn, record);
            this.save(plan);
            record.set("status", await this.portal.hub.backend.restart_thread(row, false));
            this.save(plan);
          }
          live = await this.snapshot();
        } else {
          throw new PyError("ValueError", "This restart action is no longer available");
        }
        this.save(plan);
      }
      if (!(plan instanceof Map)) throw new PyError("TypeError", `'${typeName(plan)}' object is not a mapping`);
      const out = new Map(plan);
      out.set("online", live !== null && live !== undefined);
      out.set("work", pyTruthy(live) ? pyItem(live, "work") : []);
      return out;
    });
  }

  tick(): Promise<void> {
    return this.locked(async () => {
      const plan = this.plan();
      const phase = pyItem(plan, "phase");
      if (!among(phase, ["waiting", "restarting", "resuming"])) return;
      const live = await this.snapshot();
      if (pyEq(phase, "waiting") && pyTruthy(live) && pyEq(pyItem(live, "instance"), pyItem(plan, "instance")) && !pyTruthy(pyItem(live, "work"))) {
        // Persist intent before launch: never restart a second time after a lost reply.
        plan.set("phase", "restarting");
        plan.set("started", float(this.now()));
        this.save(plan);
        await this.portal.ops!.start("restart");
        return;
      }
      if (pyTruthy(live) && !pyEq(pyItem(live, "instance"), pyItem(plan, "instance"))) {
        for (const record of values(pyItem(plan, "threads"))) {
          if (pyEq(pyItem(record, "status"), "Resume queued")) {
            setKey(record, "status", await this.portal.hub.backend.restart_thread(record, "check"));
            this.save(plan);
            continue;
          }
          if (!pyEq(pyItem(record, "status"), "Pause requested")) continue;
          // A lost acknowledgement is not permission to resend.
          setKey(record, "status", "Needs review");
          this.save(plan);
          setKey(record, "status", await this.portal.hub.backend.restart_thread(record, true));
          this.save(plan);
        }
        plan.set("phase", values(pyItem(plan, "threads")).some(r => pyEq(pyItem(r, "status"), "Resume queued")) ? "resuming" : "done");
        this.save(plan);
      } else if (pyEq(phase, "restarting") && this.now() - toNumber(pyItem(plan, "started")) > RESTART_TIMEOUT) {
        plan.set("phase", "failed");
        plan.set("error", RESTART_FAILED);
        this.save(plan);
      }
    });
  }

  /** The watchdog: a tick every second; a failure is recorded on the plan without stopping it. */
  async watch(stopped: () => boolean = () => false): Promise<void> {
    while (!stopped()) {
      await this.sleep(WATCH_EVERY);
      if (stopped()) return;
      try {
        await this.tick();
      } catch (error) {
        if (isConnectionError(error)) continue;
        const plan = this.plan();
        plan.set("phase", "failed");
        plan.set("error", error instanceof PyError || error instanceof StoreError ? error.message : String((error as Error).message ?? error));
        this.save(plan);
      }
    }
  }
}
