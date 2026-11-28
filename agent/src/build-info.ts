import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const ROOT = resolve(import.meta.dir, "..");

export type BuildInfo = { version: string; build: string };

function git(...args: string[]): string | null {
  const out = Bun.spawnSync(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "ignore" });
  return out.exitCode === 0 ? out.stdout.toString().trim() : null;
}

/** The running checkout's version and commit, read once at startup so it names what booted, not a later HEAD. */
export function readBuildInfo(): BuildInfo {
  const pkg = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
  const sha = git("rev-parse", "HEAD");
  if (!sha) return { version: pkg.version, build: pkg.version };
  const dirty = Boolean(git("status", "--porcelain", "--untracked-files=no"));
  const date = git("log", "-1", "--format=%cs");
  const short = `${sha.slice(0, 7)}${dirty ? "-dirty" : ""}`;
  return {
    version: `${pkg.version}+${short}`,
    build: [`${pkg.version}+${sha}${dirty ? " with local changes" : ""}`, date].filter(Boolean).join(", "),
  };
}
