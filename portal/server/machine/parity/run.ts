// Runs the shared cases through the port, printing the same lines driver.py prints.
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PyFloat, pyFloat, StoreError } from "../../store/python.ts";
import { Environments, exec, MAX_ITEMS, MAX_LINKS, parse, STATUSES } from "../environments.ts";
import { agentVersion, Job, type JobDeps, LOG_TAIL, parseVersion, STEP_TIMEOUT, UPDATE_TIMEOUT } from "../machine_job.ts";
import { MachineLoad, WARN_AT, WINDOW } from "../machine_load.ts";
import { CHECK_EVERY, fetchWith, ref, ReleaseUpdate, runWith, START_GRACE } from "../release_update.ts";
import { RestartPanel, type Backend, type PanelPortal } from "../restart_panel.ts";
import { Store } from "../../store/store.ts";
import { JOB_FILE, JOB_STALE, KINDS, MachineOps, taskName, UPSTREAM } from "../machine_ops.ts";
import { PyError } from "../py.ts";
import { runProcess, type Runner } from "../process.ts";
import type { Case, FileSpec, Step } from "./cases.ts";

/** The tagged JSON driver.encode prints. Ints are bigint or whole numbers flagged by `ints`. */
export function encode(value: unknown, wholeIsInt = false): unknown {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "string") return value ?? null;
  if (typeof value === "bigint") return { int: intText(value) };
  if (typeof value === "number") return wholeIsInt && Number.isInteger(value) ? { int: String(value) } : { float: pyFloat(value) };
  if (value instanceof Int) return { int: String(value.value) };
  if (value instanceof PyFloat) return { float: pyFloat(value.value) };
  if (Array.isArray(value)) return value.map(v => encode(v, wholeIsInt));
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, encode(v, wholeIsInt)]));
  return Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, encode(v, wholeIsInt)]));
}

/** str(int): CPython refuses past 4300 digits, as json.dumps on the route would too. */
function intText(value: bigint): string {
  const text = value.toString();
  if (text.replace("-", "").length > 4300) {
    throw new PyError("ValueError", "Exceeds the limit (4300 digits) for integer string conversion; use sys.set_int_max_str_digits() to increase the limit");
  }
  return text;
}

/** A JS number that Python holds as an int. */
export class Int {
  constructor(readonly value: number) {}
}

export function put(base: string, files: Record<string, FileSpec>) {
  for (const [name, spec] of Object.entries(files)) {
    const path = join(base, name);
    if (existsSync(path) || isLink(path)) rmSync(path, { recursive: true, force: true });
    if (spec === null) continue;
    mkdirSync(dirname(path), { recursive: true });
    if (typeof spec === "string") writeFileSync(path, spec);
    else if ("hex" in spec) writeFileSync(path, Buffer.from(spec.hex, "hex"));
    else mkdirSync(path);
  }
}

const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

export function attempt(call: () => unknown, wholeIsInt = false) {
  try {
    return { ok: encode(call(), wholeIsInt) };
  } catch (error) {
    if (!(error instanceof PyError) && !(error instanceof StoreError)) throw error;
    return { error: [error.type, error.message] };
  }
}

/** What Python raises using `load` after its constructor failed (it is still None). */
const loaded = (load: MachineLoad | undefined, attr: string) => {
  if (!load) throw new PyError("AttributeError", `'NoneType' object has no attribute '${attr}'`);
  return load;
};

class Clock {
  now = 0;
  calls = 0;
  tick = () => {
    this.calls++;
    return this.now;
  };
}

function runLoad(c: Case, base: string) {
  const clock = new Clock();
  let load: MachineLoad | undefined;
  const out: unknown[] = [];
  for (const step of c.steps as Step[]) {
    if (step.now !== undefined) clock.now = step.now;
    if (step.op === "files") {
      put(base, step.files as Record<string, FileSpec>);
      out.push(null);
    } else if (step.op === "new") {
      const proc = join(base, (step.proc as string | undefined) ?? "proc");
      const window = step.window as number | undefined;
      out.push(attempt(() => {
        load = new MachineLoad(proc, { clock: clock.tick, ...(window === undefined ? {} : { window }) });
        return load.available;
      }));
    } else if (step.op === "available") out.push(attempt(() => loaded(load, "available").available));
    else if (step.op === "read") out.push(attempt(() => loaded(load, "read").read()));
    else if (step.op === "samples") out.push(attempt(() => loaded(load, "samples").samples));
    else throw new Error(`unknown op ${step.op}`);
  }
  return { steps: out, clock_calls: clock.calls, consts: encode([new Int(WARN_AT), WINDOW]) };
}

/** json.dumps's default ASCII escaping: every unit past 0x7e as \\uXXXX, as driver.py prints. */
const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** $BASE is the case's folder, $PY the Python the driver runs under. */
function sub(value: unknown, base: string, python: string): unknown {
  if (typeof value === "string") return value.replaceAll("$BASE", base).replaceAll("$PY", python);
  if (Array.isArray(value)) return value.map(v => sub(v, base, python));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sub(v, base, python)]));
  return value;
}

async function attemptAsync(make: () => Promise<unknown>, wholeIsInt = false) {
  try {
    return { ok: encode(await make(), wholeIsInt) };
  } catch (error) {
    if (!(error instanceof PyError) && !(error instanceof StoreError)) throw error;
    return { error: [error.type, error.message] };
  }
}

async function waitFile(path: string) {
  for (let i = 0; i < 500; i++) {
    if (existsSync(path)) return true;
    await Bun.sleep(20);
  }
  return false;
}

/** The python version of `env.x` when the constructor failed and env is still None. */
const made = (env: Environments | undefined, attr: string) => {
  if (!env) throw new PyError("AttributeError", `'NoneType' object has no attribute '${attr}'`);
  return env;
};

async function runEnv(c: Case, base: string, python: string) {
  const clock = new Clock();
  let env: Environments | undefined;
  const tasks = new Map<string, Promise<unknown>>();
  const out: unknown[] = [];
  const call = async (step: Step): Promise<unknown> => {
    if (step.op === "new") {
      return attemptAsync(async () => {
        env = new Environments(step.command, {
          clock: clock.tick,
          ...("stop_command" in step ? { stopCommand: step.stop_command } : {}),
          ...("ttl" in step ? { ttl: step.ttl as number } : {}),
          ...("timeout" in step ? { timeout: step.timeout as number } : {}),
          ...("stop_timeout" in step ? { stopTimeout: step.stop_timeout as number } : {}),
        });
        return [env.args, env.stopArgs, env.ttl, env.timeout, env.stopTimeout];
      });
    }
    if (step.op === "read") return attemptAsync(() => made(env, "read").read());
    if (step.op === "stop") return attemptAsync(() => made(env, "stop").stop(step.name as string));
    if (step.op === "parse") return attemptAsync(async () => parse(step.raw as string));
    if (step.op === "exec") return attemptAsync(() => exec(step.argv as string[], step.timeout as number));
    throw new Error(`unknown op ${step.op}`);
  };
  for (const raw of c.steps) {
    const step = sub(raw, base, python) as Step;
    if (step.now !== undefined) clock.now = step.now;
    if (step.op === "files") {
      put(base, step.files as Record<string, FileSpec>);
      out.push(null);
    } else if (step.op === "start") {
      tasks.set(step.id as string, call(step.call as Step));
      await Promise.resolve();
      out.push(null);
    } else if (step.op === "await") {
      out.push(await tasks.get(step.id as string));
      tasks.delete(step.id as string);
    } else if (step.op === "wait_file") out.push(await waitFile(step.path as string));
    else if (step.op === "text") out.push(existsSync(step.path as string) ? await Bun.file(step.path as string).text() : null);
    else if (step.op === "state") out.push(encode([env!.cached === null, new Int(env!.generation), env!.running === null]));
    else out.push(await call(step));
  }
  return { steps: out, clock_calls: clock.calls, consts: encode([new Int(MAX_ITEMS), new Int(MAX_LINKS), [...STATUSES]]) };
}

async function runJob(c: Case, base: string, python: string) {
  const clock = new Clock();
  let stamps = 0, ids = 0;
  const stamp = () => `00:00:${String(++stamps).padStart(2, "0")}`;
  // Every command's timeout, as the job hands it to the process runner.
  const timeouts: unknown[] = [];
  const recordingRun: Runner = (argv, timeout, mode) => {
    timeouts.push([String(argv[0]).slice(String(argv[0]).lastIndexOf("/") + 1), timeout]);
    return runProcess(argv, timeout, mode);
  };
  const deps: JobDeps = { now: clock.tick, stamp, pid: () => 4242, run: recordingRun };
  const hub = { connected: false as unknown };
  const spawned: string[] = [];
  let ops: MachineOps | undefined;
  const savedPath = process.env.PATH;
  const out: unknown[] = [];
  const opsOf = (attr: string) => {
    if (!ops) throw new PyError("AttributeError", `'NoneType' object has no attribute '${attr}'`);
    return ops;
  };
  try {
    for (const raw of c.steps) {
      const step = sub(raw, base, python) as Step;
      if (step.now !== undefined) clock.now = step.now;
      if (step.op === "files") {
        put(base, step.files as Record<string, FileSpec>);
        out.push(null);
      } else if (step.op === "text") {
        const path = step.path as string;
        out.push(existsSync(path) && lstatSync(path).isFile() ? new TextDecoder().decode(await Bun.file(path).bytes()) : null);
      } else if (step.op === "parse_version") out.push(attempt(() => parseVersion(step.text), true));
      else if (step.op === "version") out.push(await attemptAsync(() => agentVersion(step.agent as unknown[], recordingRun), true));
      else if (step.op === "job") out.push(await attemptAsync(() => new Job(step.path as string, deps).main(), true));
      else if (step.op === "ops") {
        out.push(attempt(() => {
          ops = new MachineOps(step.data as string, step.home as string, (step.hermes as unknown[] | undefined) ?? null, hub, {
            ...("agent" in step ? { agentName: step.agent as string } : {}),
            ...("platform" in step ? { platform: step.platform as string } : {}),
            clock: clock.tick,
            run: recordingRun,
            spawn: jobPath => void spawned.push(jobPath),
            newId: () => `${String(++ids).padStart(4, "0")}${"a".repeat(28)}`.slice(0, 12),
            sleep: () => new Promise(() => {}),
          });
          return [ops.agent, ops.agentName, ops.platform, ops.jobPath];
        }, true));
      } else if (step.op === "path") {
        process.env.PATH = step.value as string;
        out.push(null);
      } else if (step.op === "timeouts") {
        out.push(encode(timeouts.map(t => [(t as unknown[])[0], (t as unknown[])[1]]), true));
        timeouts.length = 0;
      } else if (step.op === "chmod") {
        chmodSync(step.path as string, 0o755);
        out.push(null);
      } else if (step.op === "patch_timeout") {
        deps.updateTimeout = step.value as number;
        out.push(null);
      } else if (step.op === "connected") {
        hub.connected = step.value;
        out.push(null);
      } else if (step.op === "ops_job") out.push(attempt(() => opsOf("job").job(), true));
      else if (step.op === "ops_running") out.push(attempt(() => opsOf("running").running(), true));
      else if (step.op === "ops_refresh") out.push(await attemptAsync(() => opsOf("refresh").refresh(), true));
      else if (step.op === "ops_start") out.push(await attemptAsync(() => opsOf("start").start(step.kind, step.channel ?? null), true));
      else if (step.op === "spawned") out.push([...spawned]);
      else if (step.op === "task_name") out.push(attempt(() => taskName(step.home as string, step.agent as string), true));
      else throw new Error(`unknown op ${step.op}`);
    }
  } finally {
    process.env.PATH = savedPath;
  }
  const consts = [new Int(UPDATE_TIMEOUT), new Int(STEP_TIMEOUT), new Int(LOG_TAIL), JOB_FILE, [...KINDS], new Int(JOB_STALE), UPSTREAM];
  return { steps: out, clock_calls: clock.calls, consts: encode(consts) };
}

type Answer = { code?: number; out?: string; files?: Record<string, FileSpec>; body?: unknown; error?: [string, string] };

/** The service manager and GitHub as a case scripts them, matching driver.FakeWorld answer for answer. */
class FakeWorld {
  answers = new Map<string, Answer[]>();
  calls: string[] = [];
  constructor(readonly base: string) {}
  run = async (argv: string[]): Promise<[number, string]> => {
    const key = argv.join(" ");
    this.calls.push(key);
    for (const [prefix, answers] of this.answers) {
      if (key.endsWith(prefix) || key.includes(prefix)) {
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (answer.files && Object.keys(answer.files).length) put(this.base, answer.files);
        return [answer.code!, answer.out!];
      }
    }
    throw new Error(`no answer for ${key}`);
  };
  fetch = (url: string): unknown => {
    this.calls.push(url);
    const answer = (this.answers.get("fetch") ?? [{ body: {} }])[0]!;
    if (answer.error) {
      const [kind, text] = answer.error;
      throw new PyError(kind, kind === "KeyError" ? `'${text}'` : text);
    }
    return toPy(answer.body);
  };
}

/** A case's JSON as Python's json.loads gives it: objects as Maps, so key order and types hold. */
const toPy = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(toPy) : v && typeof v === "object" ? new Map(Object.entries(v).map(([k, x]) => [k, toPy(x)])) : v;

async function runRelease(c: Case, base: string, python: string) {
  const clock = new Clock();
  const world = new FakeWorld(base);
  let update: ReleaseUpdate | undefined;
  const out: unknown[] = [];
  for (const raw of c.steps) {
    const step = sub(raw, base, python) as Step;
    if (step.now !== undefined) clock.now = step.now;
    if (step.op === "files") {
      put(base, step.files as Record<string, FileSpec>);
      out.push(null);
    } else if (step.op === "answer") {
      world.answers.set(step.key as string, structuredClone(step.answers as Answer[]));
      out.push(null);
    } else if (step.op === "new") {
      update = new ReleaseUpdate((step.root as string | undefined) ?? base, { run: world.run, fetch: world.fetch, platform: (step.platform as string | undefined) ?? "linux", clock: clock.tick });
      out.push(null);
    } else if (step.op === "view") out.push(await attemptAsync(() => update!.view(step.fresh ?? false), true));
    else if (step.op === "start") out.push(await attemptAsync(() => update!.start(), true));
    else if (step.op === "calls") {
      out.push([...world.calls]);
      world.calls.length = 0;
    } else if (step.op === "ref") out.push(attempt(() => ref(step.version as string), true));
    else if (step.op === "real_run") {
      // The module's own runner, with the timeout it hands the process runner recorded.
      const seen: unknown[] = [];
      const runner = runWith((argv, timeout, mode) => {
        seen.push(new Int(timeout));
        return runProcess(argv, timeout, mode);
      });
      out.push([await attemptAsync(() => runner(step.argv as string[]), true), encode(seen)]);
    } else if (step.op === "real_fetch") {
      // The module's own GitHub fetch, answered locally, with the url, Accept and timeout recorded.
      const seen: unknown[] = [];
      const fetcher = fetchWith(async (url, accept, timeout) => {
        seen.push([url, accept, new Int(timeout)]);
        return new Response(step.body as string);
      });
      out.push([await attemptAsync(async () => fetcher(step.url as string), true), encode(seen)]);
    }
    else if (step.op === "state") out.push(encode([update!.latest, update!.checked, update!.error, update!.target, update!.started]));
    else throw new Error(`unknown op ${step.op}`);
  }
  return { steps: out, clock_calls: clock.calls, consts: encode([new Int(CHECK_EVERY), new Int(START_GRACE)]) };
}

type ThreadAnswer = { status?: string; error?: string; clear_work?: boolean };

/** The hub's gateway as a case scripts it, matching driver.Gateway call for call. */
class Gateway implements Backend {
  live: unknown = null;
  workErrors = 0;
  handoff: { then?: unknown; error?: boolean } = {};
  answers: ThreadAnswer[] = [];
  calls: unknown[] = [];
  constructor(readonly hub: { connected: unknown }) {}
  async restart_work() {
    if (this.workErrors) {
      this.workErrors--;
      throw new PyError("ConnectionError", "link closed");
    }
    return this.live;
  }
  async restart_thread(row: unknown, resume: boolean | "check") {
    const turn = row instanceof Map ? (row.has("turn") ? row.get("turn") : null) : null;
    this.calls.push([turn, resume]);
    const answer = this.answers.shift();
    if (answer) {
      if (answer.error) throw new PyError(answer.error, "thread call failed");
      if (answer.clear_work) (this.live as Map<string, unknown>).set("work", []);
      return answer.status;
    }
    if (resume) return "Resumed";
    const work = (this.live as Map<string, unknown>).get("work") as unknown[];
    const at = work.findIndex(r => r === row || JSON.stringify(encode(r, true)) === JSON.stringify(encode(row, true)));
    if (at < 0) throw new PyError("ValueError", "list.remove(x): x not in list");
    work.splice(at, 1);
    return "Pause requested";
  }
  async gateway_handoff() {
    this.calls.push(["handoff"]);
    if ("then" in this.handoff) {
      this.live = toPy(this.handoff.then);
      this.hub.connected = this.live !== null;
    }
    if (this.handoff.error) throw new PyError("ConnectionError", "old gateway went away");
  }
}

class FakeOps {
  jobs: string[] = [];
  constructor(readonly busy: boolean, readonly fail: string | null) {}
  running() {
    return this.busy;
  }
  async start(kind: string) {
    this.jobs.push(kind);
    if (this.fail) throw new PyError("ValueError", this.fail);
  }
}

class Stop {}

async function runPanel(c: Case, base: string, python: string) {
  const clock = new Clock();
  let mono = 0, sleeps = 0, limit: number | null = null;
  const sleep = async (seconds: number) => {
    mono += seconds;
    sleeps++;
    if (limit !== null && sleeps > limit) throw new Stop();
    await Promise.resolve();
  };
  mkdirSync(join(base, "store"), { recursive: true });
  const store = new Store(join(base, "store", "portal.db"));
  const hub = { connected: false as unknown, backend: undefined as unknown as Backend };
  const gateway = new Gateway(hub);
  hub.backend = gateway;
  const portal: PanelPortal = { store, hub, ops: null };
  const panel = new RestartPanel(portal, { now: clock.tick, monotonic: () => mono, sleep });
  const out: unknown[] = [];
  try {
    for (const raw of c.steps) {
      const step = sub(raw, base, python) as Step;
      if (step.now !== undefined) clock.now = step.now;
      if (step.op === "live") {
        gateway.live = toPy(step.value);
        hub.connected = "connected" in step ? step.connected : step.value !== null;
        out.push(null);
      } else if (step.op === "gateway") {
        if ("work_errors" in step) gateway.workErrors = step.work_errors as number;
        if ("handoff" in step) gateway.handoff = step.handoff as Gateway["handoff"];
        if ("answers" in step) gateway.answers = structuredClone(step.answers as ThreadAnswer[]);
        out.push(null);
      } else if (step.op === "ops") {
        portal.ops = step.none ? null : new FakeOps(Boolean(step.busy), (step.fail as string | undefined) ?? null);
        out.push(null);
      } else if (step.op === "request") out.push(await attemptAsync(() => panel.request("body" in step ? toPy(step.body) : null), true));
      else if (step.op === "tick") out.push(await attemptAsync(() => panel.tick(), true));
      else if (step.op === "watch") {
        sleeps = 0;
        limit = step.ticks as number;
        try {
          await panel.watch();
        } catch (error) {
          if (!(error instanceof Stop)) throw error;
        }
        limit = null;
        out.push(null);
      } else if (step.op === "lifecycle") {
        limit = 0;
        sleeps = 0;
        const stop = panel.lifecycle();
        await stop();
        limit = null;
        out.push(null);
      } else if (step.op === "plan") out.push(attempt(() => panel.plan(), true));
      else if (step.op === "set_plan") {
        store.setMeta("gateway_restart_plan", toPy(step.value));
        out.push(null);
      } else if (step.op === "meta") {
        const rows = store.db.query("SELECT value FROM meta WHERE key=?").values("gateway_restart_plan");
        out.push(rows.length ? rows[0]![0] : null);
      } else if (step.op === "calls") {
        out.push(encode([gateway.calls, portal.ops instanceof FakeOps ? portal.ops.jobs : null, gateway.live, new PyFloat(mono)], true));
        gateway.calls = [];
      } else throw new Error(`unknown op ${step.op}`);
    }
  } finally {
    store.close();
  }
  return { steps: out, clock_calls: clock.calls };
}

const RUNNERS: Record<string, (c: Case, base: string, python: string) => object | Promise<object>> = {
  machine_load: runLoad, environments: runEnv, machine_job: runJob, release_update: runRelease, restart_panel: runPanel,
};

export async function runCases(cases: Case[], root: string, python: string, keep = false): Promise<string[]> {
  const lines: string[] = [];
  for (const [i, c] of cases.entries()) {
    const base = join(root, String(i));
    if (!keep) rmSync(base, { recursive: true, force: true });
    mkdirSync(base, { recursive: true });
    lines.push(asciiJson({ case: c.name, ...(await RUNNERS[c.module]!(c, base, python)) }));
  }
  return lines;
}
