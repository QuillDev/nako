/**
 * Import this first. It runs the script again in a sandbox whose only network is this machine's loopback, with an empty environment and a
 * made-up home folder, so nothing the script starts can reach a real address or a real login. A helper that is already in one runs as it is.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const networks = () => readFileSync("/proc/net/dev", "utf8").split("\n").slice(2).map(l => l.split(":")[0]!.trim()).filter(Boolean);
const hasNetwork = () => networks().some(name => name !== "lo");
if (process.env.NAKO_OFFLINE !== "1" && hasNetwork()) {
  const home = mkdtempSync(join(tmpdir(), "nako-offline-"));
  // As it was started, so `bun test --preload` runs again too.
  const args = readFileSync("/proc/self/cmdline", "utf8").split("\0").slice(1, -1), binary = process.env.NAKO_BLOOD_BINARY;
  const run = Bun.spawnSync(["bwrap", "--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", process.execPath, ...args],
    { env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmpdir(), NAKO_OFFLINE: "1", ...(binary && { NAKO_BLOOD_BINARY: binary }) }, stdio: ["ignore", "inherit", "inherit"] });
  process.exit(run.exitCode ?? 1);
}
if (hasNetwork()) { console.log("this needs a sandbox without a network"); process.exit(2); }
// Asked by a process of its own, since what the tests start must be cut off too. 192.0.2.1 is kept for documentation. Bun calls every failure a refusal, so bash asks.
const outside = Bun.spawnSync(["timeout", "3", "bash", "-c", "exec 3<>/dev/tcp/192.0.2.1/443"], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
if (outside.exitCode === 0 || !outside.stderr.toString().includes("Network is unreachable")) { console.log("an outside address didn't fail in the sandbox"); process.exit(2); }
