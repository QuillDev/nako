import { Database } from "bun:sqlite";
import { z } from "zod";
import { join } from "node:path";
import { loginApp } from "./login.ts";

const [configPath, portArg] = process.argv.slice(2);
if (!configPath || !portArg) throw new Error("Usage: bun portal/server/main.ts <sandbox-server.json> <port>");
const config = z.object({ data: z.string(), origin: z.url(), android_cert_sha256: z.string().nullish() }).parse(await Bun.file(configPath).json());
const port = z.coerce.number().int().min(0).max(65535).parse(portArg);
const db = new Database(join(config.data, "portal.db"), { readwrite: true, create: false });
db.run("PRAGMA busy_timeout=5000");
const app = loginApp(db, new URL(config.origin), config.android_cert_sha256 ?? undefined).listen({ hostname: "127.0.0.1", port, maxRequestBodySize: 64 * 1024 });
console.log(`http://127.0.0.1:${app.server!.port}`);
