import { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { front, type Route } from "./front.ts";
import { loginApp } from "./login.ts";

// Listens where the Python server would (port and port+1) and passes every forwarded route to it on
// pythonPort and pythonPort+1. Routes marked native in parity/routes.json answer here instead.
const [configPath, portArg, pythonArg, routesArg] = process.argv.slice(2);
if (!configPath || !portArg || !pythonArg) throw new Error("Usage: bun portal/server/front-main.ts <server.json> <port> <python-port> [routes.json]");
const config = z.object({ data: z.string(), origin: z.url(), android_cert_sha256: z.string().nullish() }).parse(await Bun.file(configPath).json());
const port = z.coerce.number().int().min(1).max(65534).parse(portArg);
const python = z.coerce.number().int().min(1).max(65534).parse(pythonArg);
const routes: Route[] = await Bun.file(routesArg ?? new URL("parity/routes.json", import.meta.url).pathname).json();
let native;
if (routes.some((route) => route.mode === "native")) {
  const db = new Database(join(config.data, "portal.db"), { readwrite: true, create: false });
  db.run("PRAGMA busy_timeout=5000");
  const login = loginApp(db, new URL(config.origin), config.android_cert_sha256 ?? undefined);
  native = (request: Request) => login.handle(request);
}
front("public", port, `http://127.0.0.1:${python}`, routes, native);
front("local", port + 1, `http://127.0.0.1:${python + 1}`, routes);
console.log(`http://127.0.0.1:${port}`);
