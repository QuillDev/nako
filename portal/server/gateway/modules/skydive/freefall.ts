import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { waylandEnv, type DesktopLease } from "../api.ts";

// Waydesk publishes a link to the display and a short alias for Hyprland's
// Unix sockets. Both must lead to this private seat, never the host session.
function display(desk: DesktopLease["desk"], prefix: string) {
  const base = process.env.XDG_RUNTIME_DIR;
  if (!base || !desk.streamPort) throw new Error("No Waydesk runtime for this desktop.");
  const path = realpathSync(join(base, waylandEnv(desk, prefix).WAYLAND_DISPLAY));
  const dir = join(base, `w${desk.streamPort}`);
  if (dirname(path) !== join(base, `nako-waydesk-${desk.name}`) || realpathSync(dir) !== dirname(path) || !statSync(path).isSocket()) {
    throw new Error("Not a private Waydesk display");
  }
  const hypr = join(dir, "hypr");
  const [signature, other] = readdirSync(hypr).filter(name => statSync(join(hypr, name, ".socket.sock"), { throwIfNoEntry: false })?.isSocket());
  if (!signature || other || readFileSync(join(hypr, signature, "hyprland.lock"), "utf8").split("\n")[1] !== basename(path)) {
    throw new Error("Cannot identify the desktop compositor");
  }
  return { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: basename(path), HYPRLAND_INSTANCE_SIGNATURE: signature };
}

export function instruction(text: string) {
  const line = text.replace(/[\r\n]+/g, " ").replaceAll("\u0085", " ").trim();
  // The interactive CLI interprets these as confirmations or local commands.
  if (!line || line.length > 4000 || /^(?:\/|(?:yes|no|y|n)$)/i.test(line) || line.includes("\0")) {
    throw new Error("Send a plain instruction of up to 4,000 characters, not a command or confirmation.");
  }
  return line;
}

export function freefall(lease: DesktopLease, prefix: string, ended: (message: string) => void) {
  const local = join(homedir(), ".local/share/nako/skydive");
  const binary = Bun.which("freefall", { PATH: local }) ?? Bun.which("freefall");
  if (!binary) throw new Error("Install Freefall on the desktop host first.");
  const seat = display(lease.desk, prefix);
  const home = mkdtempSync(join(tmpdir(), "skydive-"));
  try {
    // No shared Freefall config, actions, alternate accounts, launcher or
    // global input fallback. Freefall handles the existing Codex login itself.
    for (const name of ["grim", "hyprctl", "wtype", "codex", "node"]) {
      const executable = Bun.which(name, { PATH: local }) ?? Bun.which(name);
      if (executable) symlinkSync(executable, join(home, name));
      else if (name !== "node" && name !== "codex") throw new Error(`Install ${name} on the desktop host first.`);
    }
    const child = spawn(binary, ["--mode", "linux", "--interactive", "--no-mic", "--no-planner", "--no-hyprland-bindings", "--timeout", "1800"], {
      cwd: home, env: { ...seat, HOME: home, PATH: home, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), ".codex") },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let closed = false;
    let ready = false;
    let message = "Connecting to Skydive…";
    const stop = () => {
      if (closed) return;
      closed = true;
      child.stdin.end();
      child.kill("SIGINT");
      setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); }, 2000).unref();
    };
    const fail = () => {
      if (closed) return;
      stop();
      ended(ready ? "Skydive disconnected." : "Couldn’t connect. Check the Codex login and Skydive access on the host.");
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.once("close", () => {
      rmSync(home, { recursive: true, force: true });
      fail();
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      if (line.startsWith("[READY]")) {
        ready = true;
        message = "Sharing this desktop with Skydive";
      } else if (line.startsWith("[SKYDIVE TEXT] ")) {
        message = line.slice("[SKYDIVE TEXT] ".length, 515);
      } else if (line.startsWith("[CONFIRM]")) {
        stop();
        ended("Skydive needs confirmation. Take over manually.");
      }
    });
    return {
      stop,
      status: () => message,
      send(text: string) {
        if (closed || !child.stdin.writable) throw new Error("Skydive disconnected.");
        child.stdin.write(`${instruction(text)}\n`);
        if (ready) message = "Sent to Skydive";
      },
    };
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
}
