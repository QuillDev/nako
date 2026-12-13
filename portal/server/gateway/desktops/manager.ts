/**
 * Virtual desktops: an Xvfb display with a window manager, a real Chrome on a CDP port and a noVNC
 * viewer, run as systemd user units. Each desktop is a folder under the root holding an `env` file
 * the units read, plus its Chrome profile. The env file also records which chat owns the desktop and
 * when it was last used, so idle desktops and desktops of finished chats get closed.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { run, which } from "../../../../agent/src/tools/shared.ts";

export type DesktopsConfig = {
  /** Where desktops keep their env files, profiles and the viewer page. */
  root?: string;
  /** Where the generated unit files go; must be on systemd's user unit path. */
  unit_dir?: string;
  /** Unit name prefix: `<prefix>@<name>.target` and `<prefix>-xvfb@<name>.service` etc. */
  unit_prefix?: string;
  /** Viewer link template; `{name}` and `{port}` are filled in. Unset means the loopback noVNC address. */
  viewer_url?: string;
  /** Command run after a desktop starts to publish its viewer (e.g. a reverse proxy alias); `{name}` and `{port}` are filled in. */
  expose_command?: string;
  /** Command run when a desktop is purged to take its viewer down again. */
  unexpose_command?: string;
  /** Minutes a chat's desktop may sit unused before it is stopped. 0 turns idle stops off. */
  idle_minutes?: number;
  /** First display is display_base + 1; at most `max_slots` desktops. */
  display_base?: number;
  /** VNC ports start at port_base + 1, noVNC at port_base + max_slots + 1, CDP at port_base + 2 * max_slots + 1. */
  port_base?: number;
  max_slots?: number;
  geometry?: string;
  chrome?: string;
  session_command?: string;
  novnc_dir?: string;
};

export const desktopLabels = z.object({
  task: z.string().trim().min(1).max(120).refine((v) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v), "Use a single line").optional(),
  stack: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/).optional(),
});
type DesktopLabels = z.infer<typeof desktopLabels>;
type OpenOptions = DesktopLabels & { createOnly?: boolean };

export type Desktop = {
  name: string;
  instance?: string;
  kind: string;
  display: number | null;
  vncPort: number | null;
  viewerPort: number;
  cdpPort: number;
  owner: string | null;
  task?: string | null;
  stack?: string | null;
  pinned?: boolean;
  createdAt: number | null;
  lastUsed: number | null;
  target: string;
};

export type DesktopState = "running" | "starting" | "stopped";

export type DesktopStatus = Desktop & {
  state: DesktopState;
  /** Unix seconds the desktop's target came up; null while stopped. */
  since: number | null;
  viewer: string;
  cdp: string;
};

export const DEFAULT_IDLE_MINUTES = 120;
const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const X11_PARTS = ["xvfb", "session", "chrome", "vnc", "novnc"] as const;

export function desktopName(name: string): string {
  if (!NAME.test(name)) throw new Error("desktop names are lowercase letters, digits and dashes, up to 31 characters");
  return name;
}

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

const num = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);

/** Removes X sockets and locks left by Xvfbs that died without cleaning up, so their displays count as free again. */
export async function sweepStaleDisplays(socketDir = "/tmp/.X11-unix", lockDir = "/tmp"): Promise<number[]> {
  if (!existsSync(socketDir)) return [];
  const listening = new Set<string>();
  const ss = await run(["ss", "-xlH"]).catch(() => null);
  for (const m of ss?.stdout.matchAll(/\/tmp\/\.X11-unix\/X(\d+)/g) ?? []) listening.add(m[1]!);
  const uid = process.getuid?.();
  const swept: number[] = [];
  for (const entry of readdirSync(socketDir)) {
    const m = /^X(\d+)$/.exec(entry);
    if (!m) continue;
    const n = m[1]!;
    const path = join(socketDir, entry);
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st || (uid !== undefined && st.uid !== uid)) continue;
    if (listening.has(n)) continue;
    if (lockAlive(join(lockDir, `.X${n}-lock`))) continue;
    rmSync(path, { force: true });
    rmSync(join(lockDir, `.X${n}-lock`), { force: true });
    swept.push(Number(n));
  }
  return swept;
}

function lockAlive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(path, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function portFree(port: number): Promise<boolean> {
  try {
    const server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

async function reachable(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function fill(template: string, d: Pick<Desktop, "name" | "viewerPort">): string {
  return template.replaceAll("{name}", d.name).replaceAll("{port}", String(d.viewerPort));
}

export function findNovnc(configured?: string): string | null {
  for (const dir of [configured, "/usr/share/novnc", "/usr/share/webapps/novnc", "/usr/local/share/novnc", "/opt/homebrew/share/novnc"]) {
    if (dir && existsSync(join(dir, "vnc.html"))) return dir;
  }
  return null;
}

/** Ubuntu's chromium package is a shell stub that only runs the snap; without snapd it isn't a browser. */
function snapStub(path: string): boolean {
  try {
    const head = readFileSync(path).subarray(0, 400).toString("utf8");
    const snap = /\/snap\/bin\/[\w-]+/.exec(head)?.[0];
    return head.startsWith("#!") && snap !== undefined && !existsSync(snap);
  } catch {
    return false;
  }
}

export function findChrome(configured?: string): string | null {
  if (configured) return existsSync(configured) ? configured : which(configured);
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const found = which(name);
    if (found && !snapStub(found)) return found;
  }
  return null;
}

export function findSessionCommand(configured?: string): string | null {
  if (configured) return configured;
  for (const name of ["openbox-session", "startxfce4", "fluxbox", "icewm-session"]) if (which(name)) return name;
  return null;
}

const bin = (name: string) => which(name) ?? `/usr/bin/${name}`;

const previews = new Map<string, Promise<string | null>>();

async function capturePreview(d: Desktop, prefix: string): Promise<string | null> {
  const env: NodeJS.ProcessEnv = { ...process.env, MAGICK_THREAD_LIMIT: "1" };
  let cmd: string[];
  if (d.kind === "x11") {
    if (d.display === null) return null;
    env.DISPLAY = `:${d.display}`;
    cmd = ["import", "-silent", "-window", "root", "-thumbnail", "480x480>", "-strip", "-quality", "65", "jpeg:-"];
  } else {
    // Custom Wayland units publish their socket name here. Never fall back to the host display.
    if (!env.XDG_RUNTIME_DIR) return null;
    const socket = readFileSync(join(env.XDG_RUNTIME_DIR, `${prefix}-${d.name}.wl`), "utf8").trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(socket)) return null;
    env.WAYLAND_DISPLAY = socket;
    cmd = ["grim", "-s", "0.25", "-t", "jpeg", "-q", "65", "-"];
  }
  const limit = 128 * 1024;
  const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "ignore", timeout: 2_000, killSignal: "SIGKILL", maxBuffer: limit });
  const [bytes, code] = await Promise.all([Bun.readableStreamToBytes(proc.stdout), proc.exited]);
  if (code !== 0 || !bytes.length || bytes.length > limit) return null;
  const image = new Bun.Image(bytes);
  const { format, width, height } = await image.metadata();
  if (format !== "jpeg") return null;
  if (width <= 480 && height <= 480) return Buffer.from(bytes).toString("base64");
  const resized = await image.resize(480, 480, { fit: "inside" }).jpeg({ quality: 65 }).buffer();
  return resized.length <= limit ? resized.toString("base64") : null;
}

export class DesktopManager {
  readonly root: string;
  readonly unitDir: string;
  readonly prefix: string;
  readonly config: DesktopsConfig;
  readonly #displayBase: number;
  readonly #portBase: number;
  readonly #maxSlots: number;

  constructor(config: DesktopsConfig = {}, rootHome = join(homedir(), ".nako-bun")) {
    this.config = config;
    this.root = config.root ?? join(rootHome, "desktops");
    this.unitDir = config.unit_dir ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user");
    this.prefix = config.unit_prefix ?? "nako-desk";
    this.#displayBase = config.display_base ?? 100;
    this.#portBase = config.port_base ?? 16000;
    this.#maxSlots = config.max_slots ?? 400;
  }

  get idleSeconds(): number {
    return (this.config.idle_minutes ?? DEFAULT_IDLE_MINUTES) * 60;
  }

  #dir(name: string) {
    return join(this.root, desktopName(name));
  }

  #envPath(name: string) {
    return join(this.#dir(name), "env");
  }

  read(name: string): Desktop | null {
    const path = this.#envPath(name);
    if (!existsSync(path)) return null;
    const env = parseEnv(readFileSync(path, "utf8"));
    const kind = env.KIND ?? "x11";
    const task = env.DESK_TASK_B64 ? Buffer.from(env.DESK_TASK_B64, "base64url").toString() : undefined;
    return {
      name,
      kind,
      instance: z.uuid().safeParse(env.DESK_ID).data,
      display: num(env.DISP),
      vncPort: num(env.VNC_PORT),
      viewerPort: num(env.NOVNC_PORT) ?? 0,
      cdpPort: num(env.CDP_PORT) ?? 0,
      owner: env.OWNER_SESSION || null,
      task: desktopLabels.shape.task.safeParse(task).data ?? null,
      stack: desktopLabels.shape.stack.safeParse(env.DESK_STACK).data ?? null,
      pinned: env.PINNED === "1",
      createdAt: num(env.CREATED_AT),
      lastUsed: num(env.LAST_USED),
      target: env.TARGET || `${this.prefix}@${name}.target`,
    };
  }

  /** Rewrites only the given keys of a desktop's env file, keeping everything else (main's stream settings, say). */
  #update(name: string, values: Record<string, string | null>) {
    const path = this.#envPath(name);
    const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l !== "") : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const line of lines) {
      const key = /^([A-Z_][A-Z0-9_]*)=/.exec(line)?.[1];
      if (key && key in values) {
        seen.add(key);
        if (values[key] !== null) out.push(`${key}=${values[key]}`);
      } else out.push(line);
    }
    for (const [key, value] of Object.entries(values)) if (!seen.has(key) && value !== null) out.push(`${key}=${value}`);
    writeFileSync(path, `${out.join("\n")}\n`, { mode: 0o600 });
  }

  names(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && NAME.test(e.name) && existsSync(join(this.root, e.name, "env")))
      .map((e) => e.name)
      .toSorted();
  }

  list(): Desktop[] {
    return this.names().flatMap((n) => this.read(n) ?? []);
  }

  viewerUrl(d: Desktop): string {
    const own = parseEnv(readFileSync(this.#envPath(d.name), "utf8")).VIEWER_URL;
    if (own) return own;
    if (this.config.viewer_url) return fill(this.config.viewer_url, d);
    return `http://127.0.0.1:${d.viewerPort}/`;
  }

  async status(d: Desktop): Promise<DesktopStatus> {
    const res = await run(["systemctl", "--user", "show", "-p", "ActiveState", "-p", "ActiveEnterTimestamp", "--timestamp=unix", d.target]);
    const props = parseEnv(res.stdout.replaceAll(/^(\w+)=/gm, (_, k: string) => `${k.toUpperCase()}=`));
    const active = props.ACTIVESTATE === "active" || props.ACTIVESTATE === "activating";
    const since = active ? num(props.ACTIVEENTERTIMESTAMP?.replace(/^@/, "")) : null;
    const cdp = `http://127.0.0.1:${d.cdpPort}`;
    const state: DesktopState = !active ? "stopped" : (await reachable(`${cdp}/json/version`)) ? "running" : "starting";
    return { ...d, state, since, viewer: this.viewerUrl(d), cdp };
  }

  async statuses(): Promise<DesktopStatus[]> {
    return Promise.all(this.list().map((d) => this.status(d)));
  }

  /** Holds the root's allocation lock while `fn` runs, so two chats never get the same slot. */
  async #locked<T>(fn: () => Promise<T>): Promise<T> {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const lock = join(this.root, ".lock");
    for (let i = 0; ; i++) {
      try {
        const fd = openSync(lock, "wx");
        writeSync(fd, String(process.pid));
        closeSync(fd);
        break;
      } catch {
        if (!lockAlive(lock)) {
          rmSync(lock, { force: true });
          continue;
        }
        if (i > 100) throw new Error(`desktop allocation lock ${lock} is held`);
        await Bun.sleep(100);
      }
    }
    try {
      return await fn();
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* already gone */
      }
    }
  }

  async #allocate(name: string, owner: string | null, { task, stack }: DesktopLabels): Promise<Desktop> {
    await sweepStaleDisplays();
    const taken = this.list();
    const displays = new Set(taken.map((d) => d.display));
    const ports = new Set(taken.flatMap((d) => [d.vncPort, d.viewerPort, d.cdpPort]));
    for (let i = 1; i <= this.#maxSlots; i++) {
      const display = this.#displayBase + i;
      const vnc = this.#portBase + i;
      const viewer = this.#portBase + this.#maxSlots + i;
      const cdp = this.#portBase + 2 * this.#maxSlots + i;
      if (displays.has(display) || [vnc, viewer, cdp].some((p) => ports.has(p))) continue;
      if (existsSync(`/tmp/.X11-unix/X${display}`) || lockAlive(`/tmp/.X${display}-lock`)) continue;
      if (!(await portFree(vnc)) || !(await portFree(viewer)) || !(await portFree(cdp))) continue;
      const dir = this.#dir(name);
      mkdirSync(dir, { mode: 0o700 });
      const now = String(Math.floor(Date.now() / 1000));
      this.#update(name, {
        DESK_NAME: name,
        DESK_ID: crypto.randomUUID(),
        KIND: "x11",
        DISP: String(display),
        VNC_PORT: String(vnc),
        NOVNC_PORT: String(viewer),
        CDP_PORT: String(cdp),
        SESSION_CMD: findSessionCommand(this.config.session_command) ?? "openbox-session",
        GEOM: this.config.geometry ?? "1440x900x24",
        PROFILE: join(dir, "chrome-profile"),
        WEB: join(this.root, "web"),
        CREATED_AT: now,
        LAST_USED: now,
        OWNER_SESSION: task ? null : owner,
        DESK_TASK_B64: task ? Buffer.from(task).toString("base64url") : null,
        DESK_STACK: stack ?? null,
      });
      return this.read(name)!;
    }
    throw new Error(`no free desktop slot (${this.#maxSlots} max)`);
  }

  /** The X11 unit files, written when missing or different. Returns whether anything changed. */
  writeUnits(): boolean {
    const chrome = findChrome(this.config.chrome);
    if (!chrome) throw new Error("no Chrome or Chromium found; run `nako desktop setup`");
    const p = this.prefix;
    const env = `EnvironmentFile=${this.root}/%i/env`;
    const part = (desc: string, body: string[], extra: string[] = []) =>
      ["[Unit]", `Description=nako desktop %i: ${desc}`, `PartOf=${p}@%i.target`, ...extra, "[Service]", env, ...body, ""].join("\n");
    const waitX = "ExecStartPre=/bin/sh -c 'for i in $$(seq 100); do [ -S /tmp/.X11-unix/X$${DISP} ] && exit 0; sleep 0.1; done; exit 1'";
    const needsX = [`Requires=${p}-xvfb@%i.service`, `After=${p}-xvfb@%i.service`];
    const files: Record<string, string> = {
      [`${p}@.target`]: ["[Unit]", "Description=nako desktop %i", `Wants=${X11_PARTS.map((s) => `${p}-${s}@%i.service`).join(" ")}`, "[Install]", "WantedBy=default.target", ""].join("\n"),
      [`${p}-xvfb@.service`]: part("virtual display", [
        // A killed Xvfb leaves its socket and lock behind, and the next start on that display fails.
        "ExecStartPre=/bin/sh -c 'p=$$(tr -d \" \" </tmp/.X$${DISP}-lock 2>/dev/null); [ -n \"$$p\" ] && kill -0 \"$$p\" 2>/dev/null || rm -f /tmp/.X11-unix/X$${DISP} /tmp/.X$${DISP}-lock'",
        `ExecStart=${bin("Xvfb")} :\${DISP} -screen 0 \${GEOM} -nolisten tcp`,
        "Restart=on-failure",
      ]),
      [`${p}-session@.service`]: part("window manager", [waitX, `ExecStart=/bin/sh -c 'export DISPLAY=:$DISP; exec ${bin("dbus-run-session")} -- $SESSION_CMD'`, "Restart=always", "RestartSec=2", "KillMode=control-group"], needsX),
      [`${p}-chrome@.service`]: part(
        "chrome",
        [
          waitX,
          `ExecStart=/bin/sh -c 'export DISPLAY=:$DISP; exec ${chrome} --user-data-dir=$PROFILE --remote-debugging-port=$CDP_PORT --remote-debugging-address=127.0.0.1 --no-first-run --no-default-browser-check --start-maximized'`,
          "Restart=always",
          "RestartSec=2",
          "KillMode=control-group",
        ],
        [...needsX, `After=${p}-session@%i.service`],
      ),
      [`${p}-vnc@.service`]: part(
        "vnc (loopback)",
        [
          // x11vnc exits when it sees a Wayland session in its environment.
          "UnsetEnvironment=WAYLAND_DISPLAY XDG_SESSION_TYPE",
          waitX,
          `ExecStart=${bin("x11vnc")} -display :\${DISP} -localhost -rfbport \${VNC_PORT} -nopw -forever -shared -quiet`,
          "Restart=on-failure",
        ],
        needsX,
      ),
      [`${p}-novnc@.service`]: part("noVNC viewer", [`ExecStart=${bin("websockify")} --web \${WEB} 127.0.0.1:\${NOVNC_PORT} 127.0.0.1:\${VNC_PORT}`, "Restart=on-failure"]),
    };
    mkdirSync(this.unitDir, { recursive: true });
    let changed = false;
    for (const [file, text] of Object.entries(files)) {
      const path = join(this.unitDir, file);
      if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
      writeFileSync(path, text);
      changed = true;
    }
    return changed;
  }

  /** The noVNC files plus an index page that connects straight away. */
  #ensureWeb() {
    const web = join(this.root, "web");
    if (existsSync(join(web, "index.html"))) return;
    const novnc = findNovnc(this.config.novnc_dir);
    if (!novnc) throw new Error("noVNC isn't installed; run `nako desktop setup`");
    mkdirSync(web, { recursive: true });
    for (const entry of readdirSync(novnc)) if (entry !== "index.html" && !existsSync(join(web, entry))) symlinkSync(join(novnc, entry), join(web, entry));
    writeFileSync(
      join(web, "index.html"),
      `<!doctype html><meta charset="utf-8"><title>desktop</title>\n<script>location.replace('vnc.html?autoconnect=1&resize=scale&reconnect=1&reconnect_delay=1000&path=websockify')</script>\n`,
    );
  }

  async #systemctl(...args: string[]) {
    const res = await run(["systemctl", "--user", ...args], { timeoutMs: 60_000 });
    if (res.exitCode !== 0) throw new Error(`systemctl --user ${args.join(" ")}: ${res.stderr.trim() || res.stdout.trim()}`);
  }

  async #resolve(name: string, owner: string | null, options: OpenOptions): Promise<Desktop> {
    const { task, stack } = desktopLabels.parse(options);
    const d = this.read(name);
    if (!d) {
      if (options.createOnly === false) throw new Error("No desktop with that name");
      // Never put profiles under the viewer's public web root or take over another folder.
      if (name === "web" || existsSync(this.#dir(name))) throw new Error(`Desktop name "${name}" is reserved; choose another name`);
      return this.#allocate(name, owner, { task, stack });
    }
    if (options.createOnly) throw new Error(`Desktop "${name}" already exists`);
    if (owner && !task && owner !== d.owner) throw new Error(`${name} doesn't belong to this chat`);
    if (task && (d.pinned || d.owner || d.task !== task)) throw new Error(`${name} doesn't belong to task "${task}"`);
    if (stack && d.stack !== stack) {
      if (d.stack || d.pinned || (!owner && !task)) throw new Error(`Cannot attach ${name} to stack "${stack}"; open with the matching task or choose a different desktop`);
      this.#update(name, { DESK_STACK: stack });
      d.stack = stack;
    }
    return d;
  }

  /** Creates the desktop when it doesn't exist, starts it, publishes its viewer and waits for Chrome. */
  async open(name: string, owner: string | null, options: OpenOptions = {}): Promise<DesktopStatus> {
    desktopName(name);
    const d = await this.#locked(() => this.#resolve(name, owner, options));
    if (d.kind === "x11") {
      this.#ensureWeb();
      if (this.writeUnits()) await this.#systemctl("daemon-reload");
      await sweepStaleDisplays();
    }
    await this.#systemctl("start", d.target);
    this.touch(name);
    const ownViewer = Boolean(parseEnv(readFileSync(this.#envPath(name), "utf8")).VIEWER_URL);
    if (this.config.expose_command && !ownViewer) await run(fill(this.config.expose_command, d).split(/\s+/).filter(Boolean), { timeoutMs: 30_000 }).catch(() => null);
    for (let i = 0; i < 60 && !(await reachable(`http://127.0.0.1:${d.cdpPort}/json/version`)); i++) await Bun.sleep(500);
    return this.status(d);
  }

  /** Marks the desktop as used now, which pushes back its idle stop. */
  touch(name: string) {
    if (this.read(name)) this.#update(name, { LAST_USED: String(Math.floor(Date.now() / 1000)) });
  }

  setOwner(name: string, owner: string | null) {
    const d = this.read(name);
    if (!d) throw new Error(`no desktop ${name}`);
    if (d.task || d.pinned) throw new Error(`${name} is persistent`);
    this.#update(name, { OWNER_SESSION: owner });
  }

  async stop(name: string): Promise<void> {
    const d = this.read(name);
    if (!d) throw new Error(`no desktop ${name}`);
    await this.#systemctl("stop", d.target);
    if (d.kind !== "x11") return;
    const parts = X11_PARTS.map((s) => `${this.prefix}-${s}@${name}.service`);
    await this.#systemctl("stop", ...parts);
    // x11vnc exits with an error when its display goes away; don't leave that as a failed unit.
    await run(["systemctl", "--user", "reset-failed", ...parts]);
  }

  /** Stops the desktop and deletes its folder, Chrome profile included. */
  async purge(name: string, expectedOwner?: string): Promise<void> {
    await this.#locked(async () => {
      const d = this.read(name);
      if (!d) throw new Error(`no desktop ${name}`);
      if (d.pinned) throw new Error(`${name} is pinned`);
      if (expectedOwner && (d.task || d.owner !== expectedOwner)) throw new Error(`${name} no longer belongs to this chat`);
      await this.stop(name);
      if (this.config.unexpose_command) await run(fill(this.config.unexpose_command, d).split(/\s+/).filter(Boolean), { timeoutMs: 30_000 }).catch(() => null);
      rmSync(this.#dir(name), { recursive: true, force: true });
    });
  }

  /** Share concurrent captures but never cache a frame or reset the idle timer. */
  async preview(name: string): Promise<string | null> {
    const d = this.read(name);
    if (!d) return null;
    const key = this.#envPath(name);
    const pending = previews.get(key);
    if (pending) return pending;
    const frame = capturePreview(d, this.prefix).catch(() => null).finally(() => previews.delete(key));
    previews.set(key, frame);
    return frame;
  }

  async screenshot(name: string, out: string): Promise<string> {
    const d = this.read(name);
    if (!d) throw new Error(`no desktop ${name}`);
    if (d.kind !== "x11" || d.display === null) throw new Error(`${name} isn't an X11 desktop; screenshot its Chrome with browser_exec instead`);
    const res = await run(["import", "-window", "root", out], { env: { ...process.env, DISPLAY: `:${d.display}` }, timeoutMs: 30_000 });
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "import failed (is ImageMagick installed?)");
    return out;
  }
}

export type ChatLiveness = {
  /** The chat's live session after following handoffs; null when finished, undefined for another profile. */
  live(sessionId: string): Promise<{ id: string } | null | undefined>;
  /** Unix seconds of the chat's newest message. */
  lastActivity(sessionId: string): Promise<number | null>;
};

export async function assertDesktopAccess(d: Desktop, sessionId: string, chats?: Pick<ChatLiveness, "live">) {
  if (d.owner && d.owner !== sessionId && (await chats?.live(d.owner))?.id !== sessionId) {
    throw new Error(`${d.name} belongs to another chat`);
  }
}

export type ReapResult = { stopped: string[]; purged: string[] };

/**
 * Closes chat-owned desktops: purges ones whose chat ended or was archived, stops ones idle past the
 * limit. Desktops nobody owns are left alone.
 */
export async function reapDesktops(manager: DesktopManager, chats: ChatLiveness, now = Date.now() / 1000): Promise<ReapResult> {
  const result: ReapResult = { stopped: [], purged: [] };
  for (const d of manager.list()) {
    if (!d.owner || d.task || d.pinned) continue;
    const live = await chats.live(d.owner);
    if (live === undefined) continue;
    if (!live) {
      await manager.purge(d.name, d.owner).then(() => result.purged.push(d.name), (e: unknown) => console.error(`desktops: couldn't purge ${d.name}`, e));
      continue;
    }
    if (manager.idleSeconds <= 0) continue;
    const last = Math.max(d.lastUsed ?? 0, d.createdAt ?? 0, (await chats.lastActivity(live.id)) ?? 0);
    if (now - last < manager.idleSeconds) continue;
    if ((await manager.status(d)).state === "stopped") continue;
    await manager.stop(d.name).then(() => result.stopped.push(d.name), (e: unknown) => console.error(`desktops: couldn't stop ${d.name}`, e));
  }
  return result;
}
