import { join } from "node:path";
import { z } from "zod";

// Runs the portal on Bun: front-main takes port and port+1 and answers everything. Any exit of it
// exits this non-zero, so the service starts it again. `--check` only proves it can start here (its
// code builds, its settings parse), with one line saying what's wrong when it can't.
// Usage: bun portal/server/serve.ts [--check] <server.json>
const args = process.argv.slice(2);
const check = args[0] === "--check";
const [configPath] = check ? args.slice(1) : args;
if (!configPath) throw new Error("Usage: bun portal/server/serve.ts [--check] <server.json>");

async function ready() {
  const config = z.object({ data: z.string(), port: z.number().int().min(1).max(65534) }).parse(await Bun.file(configPath!).json());
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "front-main.ts")], target: "bun" });
  if (!built.success) throw new Error(built.logs.map(String).join("; ") || "front-main.ts doesn't build");
  return config.port;
}
const port = await ready().catch((error: unknown) => {
  if (!check) throw error;
  console.error(String(error instanceof z.ZodError ? z.prettifyError(error) : error).replaceAll("\n", " "));
  process.exit(1);
});
if (check) process.exit(0);

let stopping = false;
const child = Bun.spawn([process.execPath, join(import.meta.dir, "front-main.ts"), configPath, String(port)], { stdio: ["ignore", "inherit", "inherit"] });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {
  stopping = true;
  child.kill();
});
const code = await child.exited;
if (stopping) process.exit(0);
console.error(`portal: the Bun server exited (${code}); exiting non-zero so its service starts it again`);
process.exit(code || 1);
