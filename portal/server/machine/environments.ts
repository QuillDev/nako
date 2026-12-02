// Environments: an optional page listing whatever a local command says is running here.
// A port of portal/dashboard/portal/environments.py; see its docstring for the JSON contract.
import { existsSync, readFileSync, statSync } from "node:fs";
import { constants, homedir, userInfo } from "node:os";
import { loads, PyValueError } from "../pyjson.ts";
import { isDict, pyGet, pyIter, pyParse, pyStr, pyTruthy, type Dict } from "../store/python.ts";
import { pyLower, pyRepr, pySlice, pySplitlines, pyStrip, squash, WORD_CLASS } from "../transcript/py.ts";
import { PyError } from "./py.ts";

export const STATUSES = ["running", "partial", "stopped"] as const;
export const MAX_ITEMS = 200;
export const MAX_LINKS = 20;
export const SESSION = new RegExp(`^[${WORD_CLASS}.\\-]{1,120}$`, "u");

/** The command failed, timed out or printed something that isn't the expected JSON. */
export class EnvironmentsError extends PyError {
  constructor(message: string) {
    super("EnvironmentsError", message);
  }
}

export type Link = { label: string; url: string };
export type Environment = { name: string; status: string; links: Link[]; memory?: bigint; detail?: string; session?: string };
export type Listing = { title: string; environments: Environment[]; links: Link[] };

const isNumber = (v: unknown) => typeof v === "number" || typeof v === "bigint" || (typeof v === "object" && v !== null && v.constructor?.name === "PyFloat");

function text(value: unknown, limit: number): string {
  return typeof value === "string" || typeof value === "boolean" || isNumber(value) ? pySlice(squash(pyStr(value)), 0, limit) : "";
}

// urllib.parse.urlsplit, as far as the scheme, the host and the ValueErrors it raises.
const C0_OR_SPACE = /^[\x00-\x20]+/;
const SCHEME_CHARS = /^[A-Za-z0-9+\-.]*$/;

function partition(s: string, sep: string): [string, string, string] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, "", ""] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}
function rpartition(s: string, sep: string): [string, string, string] {
  const i = s.lastIndexOf(sep);
  return i < 0 ? ["", "", s] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}

function ipv4(s: string): boolean {
  if (s.includes("/") || !s) return false;
  const octets = s.split(".");
  return octets.length === 4 && octets.every(o => /^[0-9]{1,3}$/.test(o) && !(o !== "0" && o[0] === "0") && Number(o) <= 255);
}

/** Python's str.split(sep, maxsplit). */
function splitMax(s: string, sep: string, max: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (out.length < max) {
    const i = rest.indexOf(sep);
    if (i < 0) break;
    out.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  out.push(rest);
  return out;
}

function ipv6(address: string): boolean {
  if (address.includes("/")) return false;
  const [addr, sep, scope] = partition(address, "%");
  if (sep && (!scope || scope.includes("%"))) return false;
  if (!addr || Array.from(addr).length > 45) return false;
  const parts = splitMax(addr, ":", 9);
  if (parts.length < 3) return false;
  if (parts.at(-1)!.includes(".")) {
    if (!ipv4(parts.pop()!)) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  let skip: number | null = null;
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i]) continue;
    if (skip !== null) return false;
    skip = i;
  }
  let hi: number, lo: number;
  if (skip !== null) {
    hi = skip;
    lo = parts.length - skip - 1;
    if (!parts[0] && --hi) return false;
    if (!parts.at(-1) && --lo) return false;
    if (8 - (hi + lo) < 1) return false;
  } else {
    if (parts.length !== 8 || !parts[0] || !parts.at(-1)) return false;
    hi = parts.length;
    lo = 0;
  }
  const hextets = [...parts.slice(0, hi), ...(lo ? parts.slice(-lo) : [])];
  return hextets.every(h => /^[0-9a-fA-F]{1,4}$/.test(h));
}

function checkBracketedHost(hostname: string) {
  if (hostname.startsWith("v") || hostname.startsWith("V")) {
    if (!/^[vV][a-fA-F0-9]+\.[^\n]+$/u.test(hostname) || hostname.endsWith("\n")) throw new PyError("ValueError", "IPvFuture address is invalid");
  } else if (ipv4(hostname)) {
    throw new PyError("ValueError", "An IPv4 address cannot be in brackets");
  } else if (!ipv6(hostname)) {
    throw new PyError("ValueError", `${pyRepr(hostname)} does not appear to be an IPv4 or IPv6 address`);
  }
}

/** urlsplit(url): its scheme and netloc (null when there is none), or the ValueError it raises. */
export function urlsplit(raw: string): { scheme: string; netloc: string | null } {
  let url = raw.replace(C0_OR_SPACE, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  const i = url.indexOf(":");
  if (i > 0 && /^[A-Za-z]/.test(url) && SCHEME_CHARS.test(url.slice(0, i))) {
    scheme = url.slice(0, i).toLowerCase();
    url = url.slice(i + 1);
  }
  let netloc: string | null = null;
  if (url.startsWith("//")) {
    const end = Math.min(...["/", "?", "#"].map(c => url.indexOf(c, 2)).filter(n => n >= 0), url.length);
    netloc = url.slice(2, end);
    const open = netloc.includes("["), close = netloc.includes("]");
    if (open !== close) throw new PyError("ValueError", "Invalid IPv6 URL");
    if (open && close) {
      const hostAndPort = rpartition(netloc, "@")[2];
      const [before, bracket, bracketed] = partition(hostAndPort, "[");
      if (bracket) {
        if (before) throw new PyError("ValueError", "Invalid IPv6 URL");
        const [host, , port] = partition(bracketed, "]");
        if (port && !port.startsWith(":")) throw new PyError("ValueError", "Invalid IPv6 URL");
        checkBracketedHost(host);
      } else {
        checkBracketedHost(partition(hostAndPort, ":")[0]);
      }
    }
  }
  if (netloc && /[^\x00-\x7f]/.test(netloc)) {
    const n = netloc.replace(/[@:#?]/g, "");
    const normalized = n.normalize("NFKC");
    if (n !== normalized && /[/?#@:]/.test(normalized)) {
      throw new PyError("ValueError", `netloc '${netloc}' contains invalid characters under NFKC normalization`);
    }
  }
  return { scheme, netloc };
}

/** urlparse(url).hostname */
export function hostname(url: string): string | null {
  const hostinfo = rpartition(urlsplit(url).netloc ?? "", "@")[2];
  const [, bracket, bracketed] = partition(hostinfo, "[");
  const host = bracket ? partition(bracketed, "]")[0] : partition(hostinfo, ":")[0];
  if (!host) return null;
  const [name, percent, zone] = partition(host, "%");
  return pyLower(name) + percent + zone;
}

function links(raw: unknown): Link[] {
  const out: Link[] = [];
  for (const link of Array.isArray(raw) ? raw : []) {
    if (!isDict(link)) continue;
    const value = pyGet(link as Dict, "url");
    const url = pyStrip(pyStr(pyTruthy(value) ? value : ""));
    // Only web links: the page renders them as anchors.
    const { scheme } = urlsplit(url);
    if (scheme !== "http" && scheme !== "https") continue;
    out.push({ label: text(pyGet(link as Dict, "label"), 60) || hostname(url) || url, url });
    if (out.length === MAX_LINKS) break;
  }
  return out;
}

/** The command's output, kept to the fields and shapes the page draws. */
export function parse(raw: string): Listing {
  try {
    loads(raw);
  } catch (error) {
    if (error instanceof PyValueError) throw new EnvironmentsError(`output isn't JSON: ${error.message}`);
    throw error;
  }
  const data = pyParse(raw);
  const list = isDict(data) ? pyGet(data as Dict, "environments") : null;
  if (!isDict(data) || !Array.isArray(list)) throw new EnvironmentsError('output needs an "environments" list');
  const items: Environment[] = [];
  for (const item of list.slice(0, MAX_ITEMS)) {
    if (!isDict(item) || !text(pyGet(item as Dict, "name"), 120)) continue;
    const get = (key: string) => pyGet(item as Dict, key);
    const status = get("status");
    const entry: Environment = {
      name: text(get("name"), 120),
      status: typeof status === "string" && (STATUSES as readonly string[]).includes(status) ? status : "stopped",
      links: links(get("links")),
    };
    const memory = get("memory");
    if ((typeof memory === "bigint" || (typeof memory === "number" && Number.isInteger(memory))) && memory >= 0) entry.memory = BigInt(memory);
    if (text(get("detail"), 200)) entry.detail = text(get("detail"), 200);
    // The chat it belongs to, when the command knows (a session id).
    const session = get("session");
    if (typeof session === "string" && SESSION.test(session)) entry.session = session;
    items.push(entry);
  }
  return { title: text(pyGet(data as Dict, "title"), 40) || "Environments", environments: items, links: links(pyGet(data as Dict, "links")) };
}

/** shlex.split(command): POSIX rules, no comments. */
export function shlexSplit(s: string): string[] {
  const out: string[] = [];
  const chars = Array.from(s);
  let i = 0;
  const WS = " \t\r\n", QUOTES = "'\"";
  for (;;) {
    let state = " ", escaped = " ", token = "", quoted = false;
    for (;;) {
      const c = i < chars.length ? chars[i++]! : "";
      if (state === " ") {
        if (!c) break;
        if (WS.includes(c)) {
          if (token || quoted) break;
        } else if (c === "\\") {
          escaped = "a";
          state = c;
        } else if (QUOTES.includes(c)) state = c;
        else {
          token = c;
          state = "a";
        }
      } else if (QUOTES.includes(state)) {
        quoted = true;
        if (!c) throw new PyError("ValueError", "No closing quotation");
        if (c === state) state = "a";
        else if (c === "\\" && state === '"') {
          escaped = state;
          state = c;
        } else token += c;
      } else if (state === "\\") {
        if (!c) throw new PyError("ValueError", "No escaped character");
        if (QUOTES.includes(escaped) && c !== state && c !== escaped) token += state;
        token += c;
        state = escaped;
      } else {
        if (!c) break;
        if (WS.includes(c)) {
          state = " ";
          if (token || quoted) break;
        } else if (QUOTES.includes(c)) state = c;
        else if (c === "\\") {
          escaped = "a";
          state = c;
        } else token += c;
      }
    }
    if (!quoted && token === "") return out;
    out.push(token);
  }
}

/** os.path.expanduser on POSIX: $HOME for "~", the passwd file for "~name". */
export function expanduser(path: string): string {
  if (!path.startsWith("~")) return path;
  let i = path.indexOf("/", 1);
  if (i < 0) i = path.length;
  let home: string | undefined;
  if (i === 1) home = process.env.HOME ?? userInfo().homedir ?? homedir();
  else {
    const name = path.slice(1, i);
    if (name === userInfo().username) home = userInfo().homedir;
    else {
      const line = existsSync("/etc/passwd") ? readFileSync("/etc/passwd", "utf8").split("\n").find(l => l.split(":")[0] === name) : undefined;
      if (line === undefined) return path;
      home = line.split(":")[5];
    }
  }
  return (home!.replace(/\/+$/, "") + path.slice(i)) || "/";
}

function args(command: unknown, setting: string): string[] {
  const out = typeof command === "string" ? shlexSplit(command) : pyIter(command).map(pyStr);
  if (!out.length) throw new PyError("ValueError", `${setting} is empty`);
  out[0] = expanduser(out[0]!);
  return out;
}

const STRERROR: Record<string, string> = {
  ENOENT: "No such file or directory", EACCES: "Permission denied", ENOEXEC: "Exec format error", ENOTDIR: "Not a directory",
  ELOOP: "Too many levels of symbolic links", ENAMETOOLONG: "File name too long", EPERM: "Operation not permitted",
};

/** The program exec would run for a bare name: the first executable on PATH; otherwise the errno exec gives. */
function resolve(program: string): string {
  if (program.includes("/")) return program;
  let denied = false;
  for (const dir of (process.env.PATH ?? "/bin:/usr/bin").split(":")) {
    const path = dir ? `${dir}/${program}` : program;
    try {
      const st = statSync(path);
      if (st.isFile() && (st.mode & 0o111) !== 0) return path;
      denied = true;
    } catch {
      continue;
    }
  }
  throw Object.assign(new Error(program), { code: denied ? "EACCES" : "ENOENT" });
}

/** f"{x:g}" */
export function formatG(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const [mantissa, expText] = x.toExponential(5).split("e");
  const exp = Number(expText);
  const trim = (s: string) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);
  if (exp < -4 || exp >= 6) return `${trim(mantissa!)}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  return trim(x.toFixed(Math.max(0, 5 - exp)));
}

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Run a command; its stdout, or EnvironmentsError naming what went wrong. */
export async function exec(argv: string[], timeout: number): Promise<string> {
  if (argv.some(a => a.includes("\0"))) throw new PyError("ValueError", "embedded null byte");
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    // An empty program name runs as each PATH folder itself, which exec refuses.
    if (argv[0] === "") throw Object.assign(new Error(""), { code: "EACCES" });
    proc = Bun.spawn([resolve(argv[0]!), ...argv.slice(1)], { stdin: "ignore", stdout: "pipe", stderr: "pipe", argv0: argv[0] });
  } catch (error) {
    const reason = STRERROR[(error as { code?: string }).code ?? ""];
    if (!reason) throw error;
    throw new EnvironmentsError(`can't run ${argv[0]}: ${reason}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"timeout">(done => (timer = setTimeout(() => done("timeout"), Math.max(0, timeout * 1000))));
  const work = Promise.all([new Response(proc.stdout as ReadableStream).bytes(), new Response(proc.stderr as ReadableStream).bytes(), proc.exited]);
  const outcome = timeout <= 0 ? "timeout" : await Promise.race([work, expired]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    proc.kill("SIGKILL");
    await proc.exited;
    throw new EnvironmentsError(`${argv[0]} took longer than ${formatG(timeout)}s`);
  }
  const [out, err] = outcome;
  const code = proc.exitCode ?? -(constants.signals[proc.signalCode as keyof typeof constants.signals] ?? 0);
  if (code !== 0) {
    const lines = pySplitlines(pyStrip(new TextDecoder().decode(err)));
    const tail = lines.length ? lines.at(-1)! : `exit ${code}`;
    throw new EnvironmentsError(`${basename(argv[0]!)} failed: ${pySlice(tail, 0, 200)}`);
  }
  return new TextDecoder().decode(out);
}

type Options = { stopCommand?: unknown; ttl?: number; timeout?: number; stopTimeout?: number; clock?: () => number };

/** Runs the command on demand, sharing one run between callers and reusing it for `ttl` seconds. */
export class Environments {
  readonly args: string[];
  readonly stopArgs: string[] | null;
  readonly ttl: number;
  readonly timeout: number;
  readonly stopTimeout: number;
  readonly clock: () => number;
  cached: Listing | null = null;
  at = 0.0;
  running: { promise: Promise<Listing>; done: boolean } | null = null;
  generation = 0;

  constructor(command: unknown, { stopCommand = null, ttl = 5.0, timeout = 20.0, stopTimeout = 60.0, clock = () => performance.now() / 1000 }: Options = {}) {
    this.args = args(command, "environments_command");
    this.stopArgs = pyTruthy(stopCommand) ? args(stopCommand, "environments_stop_command") : null;
    this.stopTimeout = stopTimeout;
    this.ttl = ttl;
    this.timeout = timeout;
    this.clock = clock;
  }

  async read(): Promise<Listing> {
    if (this.cached !== null && this.clock() - this.at < this.ttl) return this.cached;
    let run = this.running;
    if (run === null || run.done) {
      const next: { promise: Promise<Listing>; done: boolean } = { promise: Promise.resolve() as never, done: false };
      // Started on the next tick, as asyncio.ensure_future schedules the task.
      const generation = this.generation;
      next.promise = Promise.resolve().then(() => this.run(generation)).finally(() => (next.done = true));
      run = this.running = next;
    }
    try {
      return await run.promise;
    } finally {
      if (this.running === run && run.done) this.running = null;
    }
  }

  /** Run the stop command for one environment the list shows as running or partial. */
  async stop(name: string): Promise<void> {
    if (this.stopArgs === null) throw new EnvironmentsError("no stop command is set");
    const listed = await this.read();
    if (!listed.environments.some(env => env.name === name && env.status !== "stopped")) throw new PyError("LookupError", name);
    await exec([...this.stopArgs, name], this.stopTimeout);
    // Drop both the cache and any read that started before this stop finished.
    this.generation += 1;
    this.cached = null;
    this.running = null;
  }

  private async run(generation: number): Promise<Listing> {
    const out = await exec(this.args, this.timeout);
    const result = parse(out);
    if (generation === this.generation) {
      this.cached = result;
      this.at = this.clock();
    }
    return result;
  }
}
