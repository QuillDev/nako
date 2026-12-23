import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type CallLog = (kind: string, data?: unknown) => void;

/** One private JSONL file per call. The owner turns this on in Settings. */
export function openCallLog(rootHome: string, startedAt: string): CallLog {
  const dir = join(rootHome, "dive-calls");
  const file = join(dir, `${startedAt.replaceAll(":", "-")}-${crypto.randomUUID().slice(0, 8)}.jsonl`);
  let failed = false;
  return (kind, data) => {
    if (failed) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), kind, data })}\n`, { mode: 0o600 });
    } catch {
      // A full disk must not end the call.
      failed = true;
      console.warn("Couldn’t save the Dive call log.");
    }
  };
}
