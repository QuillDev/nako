import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function expandPath(path: string, cwd: string): string {
  const p = path.trim();
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

export function scratchDir(profileHome: string): string {
  const dir = join(profileHome, "cache", "scratch");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Saves full text that was too large to return inline; returns the file path. */
export function spill(profileHome: string, prefix: string, text: string): string {
  const path = join(scratchDir(profileHome), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  writeFileSync(path, text, "utf8");
  return path;
}

/** Keeps the head and tail of `text` within `limit` chars, noting what was cut. */
export function headTail(text: string, limit: number, footer = ""): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const half = Math.floor(limit / 2);
  const omitted = text.length - half * 2;
  return {
    text: `${text.slice(0, half)}\n\n[... ${omitted} characters omitted ...]${footer}\n\n${text.slice(-half)}`,
    truncated: true,
  };
}

export function which(cmd: string): string | null {
  return Bun.which(cmd);
}

export type RunResult = { stdout: string; stderr: string; exitCode: number };

export async function run(
  argv: string[],
  options?: { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string | undefined> },
): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    cwd: options?.cwd,
    env: options?.env,
    stdin: options?.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = options?.timeoutMs ? setTimeout(() => proc.kill("SIGKILL"), options.timeoutMs) : undefined;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
  }
}
