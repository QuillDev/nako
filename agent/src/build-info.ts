import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");

export type BuildInfo = { version: string; build: string };

function git(root: string, ...args: string[]): string | null {
  const out = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
  return out.exitCode === 0 ? out.stdout.toString().trim() : null;
}

/** Read the selected next release, not the newest download (which might never be activated). */
export function nextServiceRelease(): string | null {
  if (!process.env.INVOCATION_ID || process.platform !== "linux") return null;
  try {
    const unit = readFileSync("/proc/self/cgroup", "utf8").trim().match(/\/([^/]+\.service)$/)?.[1];
    if (!unit || !Bun.which("systemctl")) return null;
    const result = Bun.spawnSync(["systemctl", "--user", "show", unit, "--property=ExecStart", "--value"], { timeout: 1000 });
    const entry = result.stdout.toString().match(/\s(\/[^;\s]*?\/releases\/[^/\s]+)\/agent\/bin\/nako-bun\.ts(?:\s|;)/)?.[1];
    if (result.exitCode !== 0 || !entry) return null;
    const version = readFileSync(join(entry, "VERSION"), "utf8").trim();
    return version || null;
  } catch { return null; }
}

/** Installed releases carry their version beside agent/. Development checkouts also show the booted commit. */
export function readBuildInfo(root = ROOT): BuildInfo {
  const releaseFile = join(root, "..", "VERSION");
  if (existsSync(releaseFile)) {
    const release = readFileSync(releaseFile, "utf8").trim();
    if (release) return { version: release, build: release };
  }
  const pkg = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
  const sha = git(root, "rev-parse", "HEAD");
  if (!sha) return { version: pkg.version, build: pkg.version };
  const dirty = Boolean(git(root, "status", "--porcelain", "--untracked-files=no"));
  const date = git(root, "log", "-1", "--format=%cs");
  const short = `${sha.slice(0, 7)}${dirty ? "-dirty" : ""}`;
  return {
    version: `${pkg.version}+${short}`,
    build: [`${pkg.version}+${sha}${dirty ? " with local changes" : ""}`, date].filter(Boolean).join(", "),
  };
}
