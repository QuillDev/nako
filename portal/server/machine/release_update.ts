// Updating this machine's Nako release from the portal, only when the owner asks.
// A port of portal/dashboard/portal/release_update.py. The installed release's own install script
// knows the channel: `install.sh --check` prints the newest version, and the update job the installer
// sets up (a user service) runs that script to install it and hand over.
import { homedir } from "node:os";
import { join } from "node:path";
import { pyItem, pyTruthy, isDict, pyGet } from "../store/python.ts";
import { BOL, pySplitlines, pyStrip, SPACE_CLASS } from "../transcript/py.ts";
import { typeName } from "../prs/py.ts";
import { readText } from "./machine_load.ts";
import { isOSError, isTimeout, runProcess, type Runner } from "./process.ts";
import { joinPath, PyError, pyPath } from "./py.ts";

// The app asks once a minute; a check this recent answers for every open tab.
export const CHECK_EVERY = 55;
// A just-started job can read as stopped for a moment before the service manager runs it.
export const START_GRACE = 15;
export const RUN_TIMEOUT = 60;
export const FETCH_TIMEOUT = 10;
const ACTIVE_STATES = ["activating", "active", "reloading"];

export function releaseRoot(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "nako");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "nako");
}

const NIGHTLY = /\.([0-9a-f]{7,40})(?=\n?(?![\s\S]))/;
/** The git ref a release version was built from: a nightly's commit, else its tag. */
export function ref(version: string): string {
  const nightly = NIGHTLY.exec(version);
  return nightly ? nightly[1]! : `v${version}`;
}

const REPO = new RegExp(`${BOL}repo=https://github\\.com/([^/${SPACE_CLASS}]+/[^/${SPACE_CLASS}]+)/releases`, "u");

/** (exit code, stdout) of a command; the error's text with code 1 when it can't run. */
export type Run = (argv: string[]) => Promise<[number, string]>;
export type Fetch = (url: string) => unknown;

/** subprocess.run(argv, capture_output=True, text=True, timeout=60): OSError and timeouts become (1, str(error)).
 * `runner` is the process runner, swappable so tests can see what it is handed. */
export const runWith = (runner: Runner = runProcess): Run => async argv => {
  try {
    const done = await runner(argv, RUN_TIMEOUT, { capture: "text" });
    return [done.returncode, done.stdout!];
  } catch (error) {
    if (isOSError(error) || isTimeout(error)) return [1, (error as PyError).message];
    throw error;
  }
};
export const run: Run = runWith();

/** One HTTP GET with an Accept header and a timeout in seconds. */
export type Get = (url: string, accept: string, timeout: number) => Promise<Response>;
const realGet: Get = (url, accept, timeout) => fetch(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(timeout * 1000) });

/** GET a GitHub API url as JSON. Network and HTTP failures are OSErrors, a bad body a ValueError. */
export const fetchWith = (get: Get = realGet): Fetch => async url => {
  let response: Response;
  try {
    response = await get(url, "application/vnd.github+json", FETCH_TIMEOUT);
  } catch (error) {
    throw new PyError("URLError", `<urlopen error ${String(error)}>`);
  }
  if (!response.ok) throw new PyError("HTTPError", `HTTP Error ${response.status}: ${response.statusText}`);
  const { loadJson } = await import("./machine_job.ts");
  return loadJson(new TextDecoder().decode(await response.arrayBuffer()));
};
export const fetchJson: Fetch = fetchWith();

const CAUGHT = new Set(["OSError", "FileNotFoundError", "PermissionError", "URLError", "HTTPError", "TimeoutError", "ValueError", "JSONDecodeError", "UnicodeDecodeError"]);

export type View = {
  installed: string | null;
  latest: string | null;
  available: boolean;
  updating: boolean;
  error: string | null;
  changes: string[] | null;
};

type Options = { run?: Run; fetch?: Fetch; platform?: string; clock?: () => number };

export class ReleaseUpdate {
  readonly root: string;
  readonly run: Run;
  readonly fetch: Fetch;
  readonly platform: string;
  readonly clock: () => number;
  // (installed, latest) -> commit titles between them, so each pair asks GitHub once.
  readonly notes = new Map<string, string[]>();
  latest: string | null = null;
  checked: number | null = null;
  error: string | null = null;
  target: string | null = null;
  started: number | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string | null = null, { run: runner = run, fetch = fetchJson, platform = process.platform, clock = () => performance.now() / 1000 }: Options = {}) {
    this.root = root ? pyPath(root) : releaseRoot();
    this.run = runner;
    this.fetch = fetch;
    this.platform = platform;
    this.clock = clock;
  }

  /** async with self.lock */
  private locked<T>(body: () => Promise<T>): Promise<T> {
    const next = this.queue.then(body, body);
    this.queue = next.catch(() => {});
    return next;
  }

  installed(): string | null {
    try {
      return pyStrip(readText(joinPath(this.root, "current/VERSION"))) || null;
    } catch (error) {
      if (isOSError(error) || (error instanceof PyError && ["IsADirectoryError", "NotADirectoryError"].includes(error.type))) return null;
      throw error;
    }
  }

  /** The GitHub repo releases come from, as the installed install script names it. */
  private repo(): string | null {
    let script: string;
    try {
      script = readText(joinPath(this.root, "current/scripts/install.sh"));
    } catch (error) {
      if (isOSError(error) || (error instanceof PyError && ["IsADirectoryError", "NotADirectoryError"].includes(error.type))) return null;
      throw error;
    }
    const found = REPO.exec(script);
    return found ? found[1]! : null;
  }

  /** Commit titles from the installed release up to the newest one, newest first; null if unknown. */
  private async changes(installed: string, latest: string): Promise<string[] | null> {
    const key = JSON.stringify([installed, latest]);
    if (!this.notes.has(key)) {
      const repo = this.repo();
      if (repo === null) return null;
      const url = `https://api.github.com/repos/${repo}/compare/${ref(installed)}...${ref(latest)}`;
      let body: unknown;
      try {
        body = await this.fetch(url);
      } catch (error) {
        if (error instanceof PyError && CAUGHT.has(error.type)) return null;
        throw error;
      }
      if (!isDict(body)) throw new PyError("AttributeError", `'${typeName(body)}' object has no attribute 'get'`);
      const commits = pyGet(body, "commits", []);
      if (!Array.isArray(commits)) throw new PyError("TypeError", `'${typeName(commits)}' object is not iterable`);
      const titles = commits.map(c => {
        const message = pyItem(pyItem(c, "commit"), "message");
        if (typeof message !== "string") throw new PyError("AttributeError", `'${typeName(message)}' object has no attribute 'split'`);
        const i = message.indexOf("\n");
        return i < 0 ? message : message.slice(0, i);
      });
      this.notes.set(key, titles.reverse().filter(t => !t.startsWith("Merge ")));
    }
    return this.notes.get(key)!;
  }

  private commands(): { check: string[]; start: string[][]; running: string[] } {
    const script = joinPath(this.root, "current/scripts");
    if (this.platform === "win32") {
      return {
        check: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", joinPath(script, "install.ps1"), "-Check"],
        start: [["schtasks", "/Run", "/TN", "nako-update"]],
        running: ["schtasks", "/Query", "/TN", "nako-update", "/FO", "CSV", "/NH"],
      };
    }
    const check = ["bash", joinPath(script, "install.sh"), "--check"];
    if (this.platform === "darwin") {
      const uid = process.getuid!();
      const job = `gui/${uid}/bot.nako.update`;
      const plist = joinPath(pyPath(process.env.HOME ?? homedir()), "Library/LaunchAgents/bot.nako.update.plist");
      // The installer unloads the job when it rewrites it; loading an already loaded job fails harmlessly.
      return { check, start: [["launchctl", "bootstrap", `gui/${uid}`, plist], ["launchctl", "kickstart", job]], running: ["launchctl", "print", job] };
    }
    return {
      check,
      start: [["systemctl", "--user", "start", "--no-block", "nako-update.service"]],
      running: ["systemctl", "--user", "is-active", "nako-update.service"],
    };
  }

  private async jobRunning(): Promise<boolean> {
    const [code, out] = await this.run(this.commands().running);
    if (this.platform === "win32") return out.includes("Running");
    if (this.platform === "darwin") return code === 0 && out.includes("state = running");
    return ACTIVE_STATES.includes(pyStrip(out));
  }

  private async check() {
    const [code, out] = await this.run(this.commands().check);
    const lines = pySplitlines(pyStrip(out));
    const version = code === 0 && pyStrip(out) ? pyStrip(lines.at(-1)!) : null;
    if (version) this.latest = version;
    this.checked = this.clock();
  }

  private async view_(updating: boolean): Promise<View> {
    const installed = this.installed();
    const available = Boolean(this.latest && this.latest !== installed);
    return {
      installed,
      latest: updating ? this.target : this.latest,
      available,
      updating,
      error: this.error,
      changes: available && !updating ? await this.changes(installed!, this.latest!) : null,
    };
  }

  /** null when this portal doesn't run from an installed release. `fresh` asks the channel now. */
  async view(fresh: unknown = false): Promise<View | null> {
    if (this.installed() === null) return null;
    return this.locked(async () => {
      let finished = false;
      if (this.target !== null) {
        if (this.clock() - this.started! < START_GRACE || (await this.jobRunning())) return this.view_(true);
        finished = true;
      }
      if (pyTruthy(fresh) || this.checked === null || this.clock() - this.checked >= CHECK_EVERY) await this.check();
      if (finished) {
        const installed = this.installed();
        if (installed !== this.target) this.error = `The update to ${this.target} didn't finish. Still on ${installed ?? "None"}.`;
        this.target = null;
      }
      return this.view_(false);
    });
  }

  async start(): Promise<View> {
    if (this.installed() === null) throw new PyError("ValueError", "This portal doesn't run from an installed release");
    const view = await this.view();
    if (view === null) throw new PyError("TypeError", "'NoneType' object is not subscriptable");
    if (view.updating) return view;
    if (!view.available) throw new PyError("ValueError", "Already up to date");
    return this.locked(async () => {
      let code = 0, out = "";
      for (const argv of this.commands().start) [code, out] = await this.run(argv);
      if (code !== 0) throw new PyError("ValueError", `Couldn't start the update${pyStrip(out) ? ": " + pyStrip(out) : ""}`);
      this.target = this.latest;
      this.started = this.clock();
      this.error = null;
      return this.view_(true);
    });
  }
}
