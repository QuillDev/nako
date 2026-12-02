// Restarting or updating this machine's agent, run apart from both the gateway and the server.
// A port of portal/dashboard/portal/machine_job.py: `bun job-main.ts <job.json>`. The server writes
// the job file and starts this in its own detached process; progress goes back into the same file,
// in the same format, so either runtime's server reads either runtime's job.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { str } from "../prs/py.ts";
import { loads, PyValueError } from "../pyjson.ts";
import { checkUtf8, pyFloat, pyGet, pyItem, pyIter, pyParse, pyTruthy, PyFloat } from "../store/python.ts";
import { pySplitlines, pyStrip, S, WORD_CLASS } from "../transcript/py.ts";
import { readText } from "./machine_load.ts";
import { isOSError, isTimeout, runProcess, type Runner } from "./process.ts";
import { capitalize, PyError, pyOSError, pyPath, withSuffix } from "./py.ts";

export const UPDATE_TIMEOUT = 40 * 60;
export const STEP_TIMEOUT = 180;
export const LOG_TAIL = 4000;
export const VERSION_TIMEOUT = 60;
export const QUERY_TIMEOUT = 30;
export const TASK_RUN_TIMEOUT = 60;

// The agent prints its own name first, so any name is read (a rebranded build has another).
const W = `[${WORD_CLASS}]`;
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const END = "(?![\\s\\S])";
export const VERSION = new RegExp(
  `${B}${W}+ Agent${S}+(v[${WORD_CLASS}.+\\-]+)(?:${S}*\\(([^)]*)\\))?(?:${S}*·${S}*([${WORD_CLASS}.\\-]+)(?=${S}*(?:·|${END})))?(?:${S}*·${S}*${W}+${S}+([0-9a-f]{7,64}))?`,
  "u",
);

export type Version = { version: string; date: string | null; channel: string | null; commit: string | null; line: string };

/** {version, date, channel, commit, line} from `<agent> --version`, or null. */
export function parseVersion(text: unknown): Version | null {
  for (const line of pySplitlines(pyTruthy(text) ? str(text) : "")) {
    const found = VERSION.exec(line);
    if (found) return { version: found[1]!, date: found[2] ?? null, channel: found[3] ?? null, commit: found[4] ?? null, line: pyStrip(line) };
  }
  return null;
}

export async function agentVersion(agent: unknown[], run: Runner = runProcess, timeout = VERSION_TIMEOUT): Promise<Version | null> {
  let done;
  try {
    done = await run([...agent, "--version"], timeout, { capture: "text" });
  } catch (error) {
    if (isOSError(error) || isTimeout(error)) return null;
    throw error;
  }
  return parseVersion(done.stdout);
}

/** json.dumps(value, indent=2), ASCII only. */
export function jsonIndent(value: unknown, level = 0): string {
  const pad = (n: number) => "\n" + "  ".repeat(n);
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `[${value.map(v => pad(level + 1) + jsonIndent(v, level + 1)).join(",")}${pad(level)}]`;
  }
  if (value instanceof Map) {
    if (!value.size) return "{}";
    return `{${[...value].map(([k, v]) => `${pad(level + 1)}${jsonText(k)}: ${jsonIndent(v, level + 1)}`).join(",")}${pad(level)}}`;
  }
  return jsonText(value);
}

function jsonText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") {
    return `"${value.replace(/[\\"\x00-\x1f\x7f-\uffff]/g, ch => {
      const named: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };
      return named[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    })}"`;
  }
  const n = value instanceof PyFloat ? value.value : (value as number | bigint);
  if (typeof n === "number" && Number.isNaN(n)) return "NaN";
  if (typeof n === "number" && !Number.isFinite(n)) return n > 0 ? "Infinity" : "-Infinity";
  if (value instanceof PyFloat || (typeof n === "number" && !Number.isInteger(n))) return pyFloat(n as number);
  return str(n);
}

/** json.loads of a file's text: Python's error class and message for anything it refuses. */
export function loadJson(text: string): unknown {
  try {
    loads(text);
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    throw new PyError(error.message.startsWith("Exceeds the limit") ? "ValueError" : "JSONDecodeError", error.message);
  }
  return pyParse(text);
}

/** Path.write_text to a temp file, then os.replace over `path`. */
export function writeAtomic(path: string, text: string) {
  const temp = withSuffix(path, ".tmp");
  try {
    writeFileSync(temp, text);
  } catch (error) {
    throw pyOSError(error, temp);
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    throw pyOSError(error, temp);
  }
}

/** Path(value): only a str makes a path. */
export function asPath(value: unknown): string {
  if (typeof value !== "string") {
    throw new PyError("TypeError", `argument should be a str or an os.PathLike object where __fspath__ returns a str, not '${typeNameOf(value)}'`);
  }
  return pyPath(value);
}

const typeNameOf = (v: unknown) =>
  v === null ? "NoneType" : typeof v === "boolean" ? "bool" : typeof v === "string" ? "str" : Array.isArray(v) ? "list" : v instanceof Map ? "dict"
    : v instanceof PyFloat || (typeof v === "number" && !Number.isInteger(v)) ? "float" : "int";

/** Path.stem */
export function stem(path: string): string {
  const name = path === "." ? "" : path.slice(path.lastIndexOf("/") + 1);
  const i = name.lastIndexOf(".");
  if (i !== -1 && name.slice(0, i).replace(/^\.+/, "")) return name.slice(0, i);
  return name;
}

export type JobDeps = { run?: Runner; now?: () => number; stamp?: () => string; pid?: () => number; updateTimeout?: number };

const pad2 = (n: number) => String(n).padStart(2, "0");
const localStamp = () => {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

export class Job {
  readonly path: string;
  readonly state: Map<string, unknown>;
  readonly logPath: string;
  readonly agent: unknown[];
  readonly run: Runner;
  readonly now: () => number;
  readonly stamp: () => string;
  readonly pid: () => number;
  readonly updateTimeout: number;

  constructor(path: string, { run = runProcess, now = () => Date.now() / 1000, stamp = localStamp, pid = () => process.pid, updateTimeout = UPDATE_TIMEOUT }: JobDeps = {}) {
    this.path = pyPath(path);
    this.state = loadJson(readText(this.path)) as Map<string, unknown>;
    this.logPath = asPath(pyItem(this.state, "log"));
    this.agent = [...pyIter(pyItem(this.state, "hermes"))];
    this.run = run;
    this.now = now;
    this.stamp = stamp;
    this.pid = pid;
    this.updateTimeout = updateTimeout;
  }

  save(changes: Record<string, unknown>) {
    for (const [k, v] of Object.entries(changes)) this.state.set(k, v);
    writeAtomic(this.path, jsonIndent(this.state));
  }

  say(line: string) {
    const text = `[${this.stamp()}] ${line}\n`;
    checkUtf8(text);
    try {
      appendFileSync(this.logPath, text);
    } catch (error) {
      throw pyOSError(error, this.logPath);
    }
  }

  /** Run one command, its output into the log; its exit code (null when it couldn't run). */
  async step(argv: unknown[], timeout: number = STEP_TIMEOUT): Promise<number | null> {
    this.say("$ " + argv.map(a => str(a)).join(" "));
    try {
      const done = await this.run(argv, timeout, { log: this.logPath });
      this.say(`exit ${done.returncode}`);
      return done.returncode;
    } catch (error) {
      if (isTimeout(error)) {
        this.say(`gave up after ${str(timeout)}s`);
        return null;
      }
      if (isOSError(error)) {
        this.say(`couldn't run it: ${(error as PyError).message}`);
        return null;
      }
      throw error;
    }
  }

  // The gateway

  private async taskRegistered(task: unknown): Promise<boolean> {
    try {
      const done = await this.run(["schtasks", "/Query", "/TN", task], QUERY_TIMEOUT, { capture: "bytes" });
      return done.returncode === 0;
    } catch (error) {
      if (isOSError(error) || isTimeout(error)) return false;
      throw error;
    }
  }

  /** Bring the gateway up as a background service. `fresh`: stop a running one first. */
  async startGateway(fresh: boolean): Promise<boolean> {
    if (pyGet(this.state, "platform") === "windows") {
      const given = pyGet(this.state, "task");
      const task = pyTruthy(given) ? given : `${capitalize(stem(asPath(this.first())))}_Gateway`;
      if (!(await this.taskRegistered(task))) {
        this.say(`no ${str(task)} scheduled task yet; installing it`);
        await this.step([...this.agent, "gateway", "install", "--if-missing", "--start-on-login", "--no-start-now"]);
      }
      if (!(await this.taskRegistered(task))) {
        this.say(`the ${str(task)} task still isn't registered, so the gateway can't be started in the background`);
        return false;
      }
      if (fresh) await this.step([...this.agent, "gateway", "stop"]);
      return (await this.step(["schtasks", "/Run", "/TN", task], TASK_RUN_TIMEOUT)) === 0;
    }
    if (fresh && (await this.step([...this.agent, "gateway", "restart"])) === 0) return true;
    return (await this.step([...this.agent, "gateway", "start"])) === 0;
  }

  private first(): unknown {
    if (!this.agent.length) throw new PyError("IndexError", "list index out of range");
    return this.agent[0];
  }

  // Jobs

  async main() {
    const kind = pyItem(this.state, "kind");
    this.save({ pid: this.pid(), status: "running" });
    const old = await agentVersion(this.agent, this.run);
    this.save({ old: versionMap(old) });
    let ok = true;
    if (kind === "update") {
      this.save({ step: "updating" });
      const argv: unknown[] = [...this.agent, "update", "--yes"];
      if (pyTruthy(pyGet(this.state, "channel"))) argv.push("--channel", pyItem(this.state, "channel"));
      const code = await this.step(argv, this.updateTimeout);
      ok = code === 0;
      this.save({ update_exit: code });
    }
    this.save({ step: "starting the gateway" });
    const started = await this.startGateway(kind !== "start");
    const fresh = await agentVersion(this.agent, this.run);
    let tail = "";
    try {
      const raw = readFileSync(this.logPath);
      tail = Array.from(new TextDecoder().decode(raw).replaceAll("\r\n", "\n").replaceAll("\r", "\n")).slice(-LOG_TAIL).join("");
    } catch {
      tail = "";
    }
    const now = this.now();
    this.save({
      status: ok && started ? "done" : "failed",
      step: null,
      started_gateway: started,
      new: versionMap(fresh),
      finished_at: Number.isInteger(now) ? new PyFloat(now) : now,
      log_tail: tail,
    });
  }
}

const versionMap = (v: Version | null) => (v === null ? null : new Map(Object.entries(v)));

