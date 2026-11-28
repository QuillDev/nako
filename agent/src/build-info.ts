import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");

export type BuildInfo = { version: string; build: string };

function git(root: string, ...args: string[]): string | null {
  const out = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
  return out.exitCode === 0 ? out.stdout.toString().trim() : null;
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
