// How busy this machine is: memory in use and CPU over the last minute, read from Linux's /proc.
// A port of portal/dashboard/portal/machine_load.py. On a system without /proc there's nothing to
// read and the portal shows nothing.
import { readFileSync, statSync } from "node:fs";
import { decodeUtf8 } from "../prs/io.ts";
import { pySplit, pySplitlines } from "../transcript/py.ts";
import { PyError, joinPath, pyInt, pyOSError, pyPath, pyRound, trueDiv } from "./py.ts";

// Above this share (percent) of memory or CPU, the app warns.
export const WARN_AT = 75;
// CPU is averaged over this many seconds, so a short build spike doesn't raise the warning.
export const WINDOW = 60.0;

export type Load = {
  memory: { used: bigint; total: bigint; percent: bigint };
  cpu: { percent: bigint | null };
  warn_at: bigint;
};

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Path.read_text(): strict UTF-8 with universal newlines. */
export function readText(path: string): string {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw pyOSError(error, path);
  }
  return decodeUtf8(bytes).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

export class MachineLoad {
  readonly proc: string;
  readonly clock: () => number;
  readonly window: number;
  // (time, busy jiffies, total jiffies) from /proc/stat, oldest first.
  readonly samples: Array<[number, bigint, bigint]> = [];

  constructor(proc = "/proc", { clock = () => performance.now() / 1000, window = WINDOW }: { clock?: () => number; window?: number } = {}) {
    this.proc = pyPath(proc);
    this.clock = clock;
    this.window = window;
    if (this.available) {
      // A starting point, so the first reading already has a CPU share.
      const now = clock();
      this.samples.push([now, ...this.cpuCounters()]);
    }
  }

  get available(): boolean {
    return isFile(joinPath(this.proc, "meminfo")) && isFile(joinPath(this.proc, "stat"));
  }

  private memory() {
    const info = new Map<string, bigint>();
    for (const line of pySplitlines(readText(joinPath(this.proc, "meminfo")))) {
      const colon = line.indexOf(":");
      const key = colon < 0 ? line : line.slice(0, colon);
      const parts = pySplit(colon < 0 ? "" : line.slice(colon + 1));
      if (parts.length) info.set(key, pyInt(parts[0]!) * 1024n);
    }
    if (!info.has("MemTotal")) throw new PyError("KeyError", "'MemTotal'");
    const total = info.get("MemTotal")!;
    // Used means what programs hold: total minus what the kernel could hand out now (cache included).
    const used = total - (info.get("MemAvailable") ?? info.get("MemFree") ?? 0n);
    return { used, total, percent: total ? pyRound(trueDiv(100n * used, total)) : 0n };
  }

  private cpuCounters(): [bigint, bigint] {
    for (const line of pySplitlines(readText(joinPath(this.proc, "stat")))) {
      if (!line.startsWith("cpu ")) continue;
      const values = pySplit(line).slice(1).map(pyInt);
      if (values.length < 4) throw new PyError("IndexError", "list index out of range");
      const idle = values[3]! + (values.length > 4 ? values[4]! : 0n); // idle + iowait
      const total = values.slice(0, 8).reduce((a, b) => a + b, 0n); // guest time is already counted in user/nice
      return [total - idle, total];
    }
    throw new PyError("ValueError", "no cpu line in /proc/stat");
  }

  /** Memory now, and CPU busy share since the oldest sample within the window. */
  read(): Load {
    const now = this.clock();
    const [busy, total] = this.cpuCounters();
    this.samples.push([now, busy, total]);
    // Keep one sample at or before the window's start, so the average spans the full minute (longer
    // after a quiet spell with nobody asking).
    while (this.samples.length > 2 && this.samples[1]![0] <= now - this.window) this.samples.shift();
    const [, busy0, total0] = this.samples[0]!;
    const spent = total - total0;
    const cpu = spent > 0n ? pyRound(trueDiv(100n * (busy - busy0), spent)) : null;
    return { memory: this.memory(), cpu: { percent: cpu }, warn_at: BigInt(WARN_AT) };
  }
}
