// Looking after this machine's agent from its portal server: its version, restarting its gateway,
// and updating it. A port of portal/dashboard/portal/machine_ops.py. Restarts and updates run as a
// detached job (machine_job.ts, started through job-main.ts), so they finish even if the gateway they
// stop, or a server replaced mid-update, goes away under them. The job file is the same file the
// Python server writes, so either one reads a job the other started.
import { mkdirSync, openSync, readFileSync, writeFileSync, closeSync } from "node:fs";
import { join } from "node:path";
import { repr, typeName } from "../prs/py.ts";
import { isDict, pyGet, pyItem, pyTruthy, PyFloat } from "../store/python.ts";
import { agentVersion, asPath, jsonIndent, loadJson, writeAtomic, type Version } from "./machine_job.ts";
import { readText } from "./machine_load.ts";
import { runProcess, type Runner } from "./process.ts";
import { capitalize, joinPath, PyError, pyOSError, pyPath } from "./py.ts";
import { ALNUM } from "./unicode.ts";

export const JOB_FILE = "mesh-job.json";
export const KINDS = ["restart", "start", "update"] as const;
// A job that never wrote a result this long after it started is taken as dead.
export const JOB_STALE = 45 * 60;
export const UPSTREAM = "hermes";
export const CHANNEL_MAX = 40;
export const LIVE_LOG_TAIL = 2000;
export const POLL_SECONDS = 1;

const VIEW_KEYS = ["id", "kind", "channel", "step", "old", "new", "update_exit", "started_gateway", "started_at", "finished_at", "log_tail"];
const ACTIVE = new Set(["starting", "running"]);

const parent = (path: string) => {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return ".";
  return slash === 0 ? "/" : path.slice(0, slash);
};
const name = (path: string) => (path === "." || path === "/" ? "" : path.slice(path.lastIndexOf("/") + 1));

/** The Windows scheduled task the agent installs for this home's gateway. */
export function taskName(home: string, agent = UPSTREAM): string {
  const path = pyPath(home);
  const task = `${capitalize(agent)}_Gateway`;
  return name(parent(path)) === "profiles" ? `${task}_${name(path)}` : task;
}

function isAlnum(text: string): boolean {
  const points = Array.from(text, ch => ch.codePointAt(0)!);
  return points.length > 0 && points.every(c => {
    let lo = 0, hi = ALNUM.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, [a, b] = ALNUM[mid]!;
      if (c < a) hi = mid - 1;
      else if (c > b) lo = mid + 1;
      else return true;
    }
    return false;
  });
}

/** `job.get(key)` on whatever the job file held: anything but a dict has no `.get`. */
function get(job: unknown, key: string, fallback: unknown = null): unknown {
  if (!isDict(job)) throw new PyError("AttributeError", `'${typeName(job)}' object has no attribute 'get'`);
  return pyGet(job, key, fallback);
}

const isNumber = (v: unknown) => typeof v === "number" || typeof v === "bigint" || typeof v === "boolean" || v instanceof PyFloat;
const toNumber = (v: unknown) => (v instanceof PyFloat ? v.value : Number(v));

/** `now - value` with `now` a float, as Python raises it for anything that isn't a number. */
function since(now: number, value: unknown): number {
  if (!isNumber(value)) throw new PyError("TypeError", `unsupported operand type(s) for -: 'float' and '${typeName(value)}'`);
  return now - toNumber(value);
}

/** Path.read_text(encoding="utf-8", errors="replace"), universal newlines. */
function readReplace(path: string): string {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw pyOSError(error, path);
  }
  return new TextDecoder().decode(bytes).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

export type Hub = { connected: unknown };
export type Spawn = (jobPath: string, outPath: string) => void;
export type OpsOptions = {
  agentName?: string | null;
  platform?: string | null;
  clock?: () => number;
  run?: Runner;
  spawn?: Spawn;
  newId?: () => string;
  sleep?: (seconds: number) => Promise<void>;
};

/** Starts job-main.ts with this Bun, in its own session, output appended to `outPath`. */
export const spawnJob: Spawn = (jobPath, outPath) => {
  const out = openSync(outPath, "a");
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "job-main.ts"), jobPath], { stdin: "ignore", stdout: out, stderr: out, detached: true, env: { ...process.env } });
    child.unref();
  } finally {
    closeSync(out);
  }
};

export type JobView = { job: Map<string, unknown> | null; gateway: boolean; hermes: Version | null };

export class MachineOps {
  readonly data: string;
  readonly home: string;
  readonly agent: unknown[] | null;
  readonly agentName: string;
  readonly hub: Hub;
  readonly platform: string;
  readonly clock: () => number;
  readonly run: Runner;
  readonly spawn: Spawn;
  readonly newId: () => string;
  readonly sleep: (seconds: number) => Promise<void>;
  info: Version | null = null;
  waiting: Promise<void> | null = null;
  private waitingDone = true;

  /** `hub.connected` says whether a gateway is dialed in; `agent` is the command that runs the agent here, or null. */
  constructor(data: string, home: string, agent: unknown[] | null, hub: Hub, options: OpsOptions = {}) {
    this.data = pyPath(data);
    this.home = pyPath(home);
    this.agent = agent && agent.length ? [...agent] : null;
    this.agentName = options.agentName || UPSTREAM;
    this.hub = hub;
    this.platform = options.platform || (process.platform === "win32" ? "windows" : "posix");
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.run = options.run ?? runProcess;
    this.spawn = options.spawn ?? spawnJob;
    this.newId = options.newId ?? (() => crypto.randomUUID().replaceAll("-", "").slice(0, 12));
    this.sleep = options.sleep ?? (seconds => Bun.sleep(seconds * 1000));
  }

  // Version

  async refresh(): Promise<Version | null> {
    if (this.agent === null) return null;
    const info = await agentVersion(this.agent, this.run);
    if (info !== null) this.info = info;
    return this.info;
  }

  // Jobs

  get jobPath(): string {
    return joinPath(this.data, JOB_FILE);
  }

  readJob(): unknown {
    try {
      return loadJson(readText(this.jobPath));
    } catch (error) {
      if (error instanceof PyError && ["JSONDecodeError", "ValueError", "UnicodeDecodeError", "FileNotFoundError", "PermissionError",
        "IsADirectoryError", "NotADirectoryError", "OSError"].includes(error.type)) return null;
      throw error;
    }
  }

  running(): boolean {
    const job = this.readJob();
    if (!pyTruthy(job)) return false;
    if (!ACTIVE.has(get(job, "status") as string)) return false;
    const started = get(job, "started_at");
    return since(this.clock(), pyTruthy(started) ? started : 0) < JOB_STALE;
  }

  /** The last restart or update and how it went, with whether the gateway is up now. */
  job(): JobView {
    const job = this.readJob();
    const gateway = pyTruthy(this.hub.connected);
    if (job === null) return { job: null, gateway, hermes: this.info };
    let status = get(job, "status");
    if (typeof status === "string" && ACTIVE.has(status)) {
      const started = get(job, "started_at");
      if (since(this.clock(), pyTruthy(started) ? started : 0) >= JOB_STALE) status = "lost";
    }
    const view = new Map<string, unknown>(VIEW_KEYS.map(k => [k, get(job, k)]));
    if (typeof status === "string" && ACTIVE.has(status)) {
      try {
        const log = asPath(pyItem(job, "log"));
        view.set("log_tail", Array.from(readReplace(log)).slice(-LIVE_LOG_TAIL).join(""));
      } catch (error) {
        if (!(error instanceof PyError && ["FileNotFoundError", "PermissionError", "IsADirectoryError", "NotADirectoryError", "OSError"].includes(error.type))
          && !(error instanceof Error && error.name === "KeyError")) throw error;
      }
    }
    view.set("status", status);
    return { job: view, gateway, hermes: this.info };
  }

  async start(kind: unknown, channel: unknown = null): Promise<JobView> {
    if (!(KINDS as readonly unknown[]).includes(kind)) throw new PyError("ValueError", `unknown job ${repr(kind)}`);
    if (this.agent === null) throw new PyError("ValueError", `Can't find the ${this.agentName} command on this machine`);
    if (channel !== null && !(typeof channel === "string" && isAlnum(channel.replaceAll("-", "").replaceAll(".", "")) && Array.from(channel).length < CHANNEL_MAX)) {
      throw new PyError("ValueError", "bad channel name");
    }
    if (this.running()) {
      const read = this.readJob();
      const current = pyTruthy(read) ? read : new Map();
      const started = get(current, "started_at", 0);
      throw new PyError("ValueError", `A ${pyStrOf(get(current, "kind"))} is already running here (started ${Math.trunc(since(this.clock(), started))}s ago)`);
    }
    try {
      mkdirSync(this.data, { recursive: true });
    } catch (error) {
      throw pyOSError(error, this.data);
    }
    const id = this.newId();
    const logPath = joinPath(this.data, `mesh-job-${kind as string}.log`);
    try {
      writeFileSync(logPath, "");
    } catch (error) {
      throw pyOSError(error, logPath);
    }
    const now = this.clock();
    const state = new Map<string, unknown>([
      ["id", id],
      ["kind", kind],
      ["channel", channel],
      ["status", "starting"],
      ["step", "starting"],
      ["started_at", Number.isInteger(now) ? new PyFloat(now) : now],
      ["hermes", this.agent],
      ["platform", this.platform],
      ["task", taskName(this.home, this.agentName)],
      ["log", logPath],
    ]);
    writeAtomic(this.jobPath, jsonIndent(state));
    this.spawn(this.jobPath, joinPath(this.data, "mesh-job.out"));
    if (this.waiting === null || this.waitingDone) {
      this.waitingDone = false;
      this.waiting = this.untilDone(id).finally(() => (this.waitingDone = true));
    }
    return this.job();
  }

  private async untilDone(id: string) {
    for (;;) {
      await this.sleep(POLL_SECONDS);
      const read = this.readJob();
      const job = pyTruthy(read) ? read : new Map();
      if (get(job, "id") !== id || !this.running()) break;
    }
    await this.refresh();
  }

  // The gateway

  /** The gateway connected: read the version it brought. */
  gatewayChanged(connected: unknown): Promise<unknown> | null {
    return pyTruthy(connected) ? this.refresh() : null;
  }
}

const pyStrOf = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "None" : repr(v));
