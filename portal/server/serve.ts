import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { z } from "zod";

// Runs the portal with the Bun front before Python, for a server.json with `"front": true`. Python
// moves to a loopback pair of its own (front_python_port, else port+2) and the front takes port and
// port+1, so everything that dialed the Python server before now reaches the front. Both are this
// process's children: when either exits (a crash, or Python's handover after it answers 409 on
// /gateway) this stops the other and exits non-zero, so the service starts both again from the
// selected release. A front that dies before it listens exits 3 instead, and portal.sh runs Python alone. `--check` only proves the front can start here (its code builds, its routes parse).
// With `"front": "alone"`, no Python starts: the front takes port and port+1 and answers everything,
// and any exit of it exits this non-zero, so the service starts it again (portal.sh has no fallback then).
// Usage: bun portal/server/serve.ts [--check] <python> <server.json>
const args = process.argv.slice(2);
const check = args[0] === "--check";
const [python, configPath] = check ? args.slice(1) : args;
if (!python || !configPath) throw new Error("Usage: bun portal/server/serve.ts [--check] <python> <server.json>");

// What the front needs before it takes the ports; with --check, one line saying what's wrong.
async function ready() {
  const raw: Record<string, unknown> = await Bun.file(configPath).json();
  const config = z.object({ data: z.string(), port: z.number().int().min(1).max(65532), front_python_port: z.number().int().min(1).max(65534).optional(), front: z.unknown().optional() }).parse(raw);
  const pattern = z.string().refine((value) => {
    try {
      new RegExp(value);
      return true;
    } catch {
      return false;
    }
  }, "not a valid pattern");
  z.array(z.object({ listener: z.enum(["public", "local"]), method: z.string(), path: z.string(), pattern, mode: z.enum(["forwarded", "native"]) }))
    .parse(await Bun.file(join(import.meta.dir, "parity/routes.json")).json());
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "front-main.ts")], target: "bun" });
  if (!built.success) throw new Error(built.logs.map(String).join("; ") || "front-main.ts doesn't build");
  const pythonPort = config.front_python_port ?? config.port + 2;
  if (Math.abs(pythonPort - config.port) < 2) throw new Error("front_python_port overlaps the portal's own ports");
  return { raw, port: config.port, pythonPort, data: config.data, alone: config.front === "alone" };
}
const { raw, port, pythonPort, data, alone } = await ready().catch((error: unknown) => {
  if (!check) throw error;
  console.error(String(error instanceof z.ZodError ? z.prettifyError(error) : error).replaceAll("\n", " "));
  process.exit(1);
});
if (check) process.exit(0);

const children: Subprocess[] = [];
let stopping = false;

async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  process.exit(code);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void stop(0));

if (alone) {
  // pythonPort only fills front-main's argument list; with "front": "alone" it dials nothing there.
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "front-main.ts"), configPath, String(port), String(pythonPort)], { stdio: ["ignore", "inherit", "inherit"] });
  children.push(child);
  const code = await child.exited;
  if (!stopping) {
    console.error(`portal: the Bun server exited (${code}); exiting non-zero so its service starts it again`);
    process.exit(code || 1);
  }
  await new Promise(() => {});
}

// Python's copy of the settings: its own ports, a local-url naming the front's loopback port, and the mark that it runs behind the front.
const pythonConfig = join(data, "server-python.json");
// `behind_front` tells serve.py the front runs PR sync, the restart watchdog and the version check.
writeFileSync(pythonConfig, JSON.stringify({ ...raw, port: pythonPort, local_url: `http://127.0.0.1:${port + 1}`, behind_front: true }, null, 2), { mode: 0o600 });

// Exit code telling scripts/portal.sh the front died before it listened, so Python should run alone.
const FRONT_FAILED = 3;

function startPython() {
  const child = Bun.spawn([python!, join(import.meta.dir, "../dashboard/serve.py"), pythonConfig], { stdio: ["ignore", "inherit", "inherit"] });
  children.push(child);
  void child.exited.then((code) => {
    if (stopping) return;
    console.error(`portal: the Python server exited (${code}); stopping the portal so its service starts it again`);
    void stop(1);
  });
}

const listening = (at: number) => new Promise<boolean>((done) => {
  const socket = connect(at, "127.0.0.1");
  socket.once("connect", () => {
    socket.end();
    done(true);
  });
  socket.once("error", () => done(false));
});

startPython();
// The front opens portal.db, which Python makes on a first start; Python may also wait for an older server to free its ports.
while (!stopping && !(await listening(pythonPort + 1))) await Bun.sleep(250);
if (!stopping) {
  // front-main prints its URL once it listens; dying before that is a front that can't start here.
  let up = false;
  const frontArgv = [process.execPath, join(import.meta.dir, "front-main.ts"), configPath, String(port), String(pythonPort)];
  const child = Bun.spawn(frontArgv, { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  void child.stdout.pipeTo(new WritableStream({ write(chunk) {
    up = true;
    process.stdout.write(chunk);
  } }));
  void child.exited.then((code) => {
    if (stopping) return;
    console.error(up ? `portal: the Bun front exited (${code}); stopping the portal so its service starts it again` : `portal: the Bun front exited (${code}) before it listened`);
    void stop(up ? 1 : FRONT_FAILED);
  });
}
