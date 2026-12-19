import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalDiveOffer } from "./local.ts";

export function signalingHelper() {
  const local = join(homedir(), ".local/share/nako/skydive");
  return Bun.which("freefall-signal", { PATH: local }) ?? Bun.which("freefall-signal");
}

// Only Freefall handles provider authentication, never the publisher or the Portal.
export async function signalOffer(offer: LocalDiveOffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = signalingHelper();
  if (!file) throw new Error("Install Freefall signaling first");
  const home = mkdtempSync(join(tmpdir(), "nako-dive-"));
  try {
    const child = Bun.spawn([file], {
      cwd: home, env: { HOME: home, PATH: home, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), ".codex") },
      stdin: new Blob([JSON.stringify(offer)]), stdout: "pipe", stderr: "ignore", signal, timeout: 15_000,
    });
    const answer = await new Response(child.stdout).text();
    if (await child.exited !== 0 || signal.aborted) throw new Error("Dive unavailable");
    return answer;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
