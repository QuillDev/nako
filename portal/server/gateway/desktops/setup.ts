/**
 * Onboarding for desktops on a clean machine: what's missing, the exact command to install it, an
 * optional install, then a real test desktop that is opened, checked and purged.
 */
import { run, which } from "../../../../agent/src/tools/shared.ts";
import { type DesktopManager, findChrome, findNovnc, findSessionCommand } from "./manager.ts";

export type Check = { name: string; ok: boolean; found?: string; packages: Record<PackageManager, string[]>; note?: string };
export type PackageManager = "apt" | "dnf" | "pacman";

const PKG: Record<string, Record<PackageManager, string[]>> = {
  xvfb: { apt: ["xvfb"], dnf: ["xorg-x11-server-Xvfb"], pacman: ["xorg-server-xvfb"] },
  wm: { apt: ["openbox", "dbus-x11"], dnf: ["openbox", "dbus-x11"], pacman: ["openbox", "dbus"] },
  x11vnc: { apt: ["x11vnc"], dnf: ["x11vnc"], pacman: ["x11vnc"] },
  novnc: { apt: ["novnc", "websockify"], dnf: ["novnc", "python3-websockify"], pacman: ["novnc", "websockify"] },
  screenshot: { apt: ["imagemagick"], dnf: ["ImageMagick"], pacman: ["imagemagick"] },
  // apt gets Google Chrome's own .deb instead: Ubuntu's chromium package only installs the snap.
  chrome: { apt: [], dnf: ["chromium"], pacman: ["chromium"] },
};

export function packageManager(): PackageManager | null {
  if (which("apt-get")) return "apt";
  if (which("dnf")) return "dnf";
  if (which("pacman")) return "pacman";
  return null;
}

/** Root runs the package manager directly; anyone else goes through sudo. */
const asRoot = (argv: string[]) => (process.getuid?.() === 0 ? argv : ["sudo", ...argv]);

export function installCommand(pm: PackageManager, packages: string[]): string[] {
  if (pm === "apt") return asRoot(["apt-get", "install", "-y", ...packages]);
  if (pm === "dnf") return asRoot(["dnf", "install", "-y", ...packages]);
  return asRoot(["pacman", "-S", "--needed", "--noconfirm", ...packages]);
}

const bin = (name: string) => which(name) ?? undefined;

const CHROME = "Chrome or Chromium";
const CHROME_DEB = "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";

/** Google Chrome from its .deb; apt resolves its dependencies and adds Google's repo for updates. */
function chromeDebSteps(): string[][] {
  const deb = "/tmp/google-chrome-stable_current_amd64.deb";
  return [["curl", "-fsSLo", deb, CHROME_DEB], asRoot(["apt-get", "install", "-y", deb])];
}

export async function checkDesktopDeps(manager: DesktopManager): Promise<Check[]> {
  const cfg = manager.config;
  const systemd = (await run(["systemctl", "--user", "is-system-running"]).catch(() => null))?.stdout.trim();
  const chrome = findChrome(cfg.chrome) ?? undefined;
  const novnc = findNovnc(cfg.novnc_dir) ?? undefined;
  const wm = findSessionCommand(cfg.session_command);
  return [
    {
      name: "systemd user session",
      ok: systemd !== undefined && systemd !== "" && systemd !== "offline",
      found: systemd,
      packages: { apt: [], dnf: [], pacman: [] },
      note: "desktops run as systemd user units; on a server run `sudo loginctl enable-linger $USER` so they survive logout",
    },
    { name: "Xvfb", ok: Boolean(bin("Xvfb")), found: bin("Xvfb"), packages: PKG.xvfb! },
    { name: "window manager", ok: Boolean(wm && which(wm.split(" ")[0]!)) && Boolean(bin("dbus-run-session")), found: wm ?? undefined, packages: PKG.wm! },
    { name: "x11vnc", ok: Boolean(bin("x11vnc")), found: bin("x11vnc"), packages: PKG.x11vnc! },
    { name: "noVNC + websockify", ok: Boolean(novnc && bin("websockify")), found: novnc, packages: PKG.novnc! },
    { name: CHROME, ok: Boolean(chrome), found: chrome, packages: PKG.chrome!, note: "Google Chrome from https://www.google.com/chrome/ also works and passes Google sign-in more often" },
    { name: "screenshots (ImageMagick import)", ok: Boolean(bin("import")), found: bin("import"), packages: PKG.screenshot! },
  ];
}

export type SetupReport = { checks: Check[]; installed: string[]; test: { ok: boolean; detail: string } | null; viewer: string };

async function installMissing(manager: DesktopManager, checks: Check[], install: boolean, log: (line: string) => void): Promise<{ checks: Check[]; installed: string[] }> {
  const pm = packageManager();
  const missing = checks.filter((c) => !c.ok);
  if (missing.length === 0) return { checks, installed: [] };
  if (!pm) {
    log("\nno apt, dnf or pacman found; install the missing pieces with your package manager.");
    return { checks, installed: [] };
  }
  const packages = [...new Set(missing.flatMap((c) => c.packages[pm]))];
  const chromeDeb = pm === "apt" && missing.some((c) => c.name === CHROME);
  const steps = [...(packages.length ? [installCommand(pm, packages)] : []), ...(chromeDeb ? chromeDebSteps() : [])];
  if (steps.length === 0) return { checks, installed: [] };
  if (!install) {
    log(`\ninstall what's missing with:\n${steps.map((cmd) => `  ${cmd.join(" ")}`).join("\n")}\nor rerun with --install to run it.`);
    return { checks, installed: [] };
  }
  if (pm === "apt") await run(asRoot(["apt-get", "update"]), { timeoutMs: 300_000 });
  let ok = true;
  for (const cmd of steps) {
    log(`\ninstalling: ${cmd.join(" ")}`);
    const res = await run(cmd, { timeoutMs: 900_000 });
    if (res.exitCode === 0) continue;
    ok = false;
    log(`install failed: ${(res.stderr || res.stdout).trim().split("\n").slice(-5).join("\n")}`);
    break;
  }
  const after = await checkDesktopDeps(manager);
  for (const c of after.filter((x) => !x.ok)) log(`still missing  ${c.name}`);
  return { checks: after, installed: ok ? [...packages, ...(chromeDeb ? ["google-chrome-stable"] : [])] : [] };
}

/** Opens a throwaway desktop, checks Chrome and the viewer answer, and purges it. */
export async function testDesktop(manager: DesktopManager, log: (line: string) => void): Promise<{ ok: boolean; detail: string }> {
  const name = `setup-test-${Date.now().toString(36)}`;
  log(`\nopening test desktop ${name}...`);
  let test: { ok: boolean; detail: string };
  try {
    const desk = await manager.open(name, null);
    const viewerOk = await fetch(`http://127.0.0.1:${desk.viewerPort}/vnc.html`).then((r) => r.ok, () => false);
    test = desk.state === "running" && viewerOk
      ? { ok: true, detail: `Chrome answered on ${desk.cdp} and the viewer served on port ${desk.viewerPort}` }
      : { ok: false, detail: `state ${desk.state}, viewer ${viewerOk ? "up" : "down"}; see journalctl --user -u '${manager.prefix}-*@${name}.service'` };
  } catch (error) {
    test = { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    if (manager.read(name)) await manager.purge(name).catch(() => undefined);
  }
  log(`${test.ok ? "test desktop works" : "test desktop failed"}: ${test.detail}`);
  return test;
}

/** Runs the onboarding: checks, optional install, re-check, then a real test desktop. */
export async function runSetup(manager: DesktopManager, options: { install: boolean; test: boolean; log: (line: string) => void }): Promise<SetupReport> {
  const { log } = options;
  const first = await checkDesktopDeps(manager);
  for (const c of first) log(`${c.ok ? "ok     " : "missing"}  ${c.name}${c.found ? `  (${c.found})` : ""}${!c.ok && c.note ? `\n         ${c.note}` : ""}`);
  const { checks, installed } = await installMissing(manager, first, options.install, log);
  const viewer = manager.config.viewer_url
    ? `viewer links follow desktops.viewer_url: ${manager.config.viewer_url}`
    : "viewer links are loopback only (http://127.0.0.1:<port>/). To reach them from elsewhere, set desktops.viewer_url (e.g. https://desk-{name}.example.com/) and put an authenticating proxy in front; desktops.expose_command runs after each start to register it.";
  log(`\n${viewer}`);
  const blocking = checks.some((c) => !c.ok && !c.name.startsWith("screenshots"));
  if (!options.test || blocking) return { checks, installed, test: null, viewer };
  return { checks, installed, test: await testDesktop(manager, log), viewer };
}

