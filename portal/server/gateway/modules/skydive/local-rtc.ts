import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

export type Peer = { stdin: Writable; stdout: Readable; kill(): void };

function binary() {
  const local = join(homedir(), ".local/share/nako/skydive");
  return Bun.which("freefall-rtc", { PATH: local }) ?? Bun.which("freefall-rtc");
}

export function hasLocalDive() { return !!binary(); }

function launch(failed: () => void): Peer {
  const file = binary();
  if (!file) throw new Error("Install Freefall RTC on the gateway first.");
  const child = spawn(file, [], { stdio: ["pipe", "pipe", "ignore"], env: { LANG: "C" }, cwd: "/" });
  child.on("error", failed).on("exit", failed);
  return { stdin: child.stdin, stdout: child.stdout, kill: () => child.kill("SIGKILL") };
}

// Freefall 0.13.1 RTC is only a media worker. No host seat, audio, user files,
// provider secrets, CLI configuration, action handlers or inherited environment.
export function openRtc(onPacket: (packet: unknown) => void, failed: () => void, start = launch) {
  const peer = start(failed);
  const { stdin, stdout } = peer;
  let stopped = false;
  let partial = "";
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    try {
      partial += chunk;
      if (partial.length > 512 * 1024) return failed();
      const lines = partial.split("\n");
      partial = lines.pop()!;
      for (const line of lines) if (!stopped) onPacket(JSON.parse(line));
    } catch { failed(); }
  });
  stdout.on("error", failed).on("close", failed).on("end", failed);
  stdin.on("error", failed);
  return {
    write(message: object, delivered?: () => void) {
      if (stopped) return;
      const image = Buffer.isBuffer(message);
      // Drop new video frames instead of queueing stale images behind a slow codec.
      if (image && stdin.writableNeedDrain) return;
      if (!stdin.writable || stdin.writableLength > 4 * 1024 * 1024) return failed();
      const payload = image ? message : Buffer.from(JSON.stringify(message));
      const size = Buffer.allocUnsafe(4);
      size.writeUInt32BE(payload.length);
      stdin.write(Buffer.concat([size, payload]), error => {
        if (error) failed();
        else if (!stopped) delivered?.();
      });
    },
    close() {
      stopped = true;
      peer.kill();
      stdin.destroy();
      stdout.destroy();
    },
  };
}
