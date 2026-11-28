import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { startChat } from "./chat.ts";

const [configPath, portArg, linkDir] = process.argv.slice(2);
if (!configPath || !portArg || !linkDir) throw new Error("Usage: bun portal/server/chat-main.ts <sandbox-server.json> <port> <new-link-directory>");
const config = z.object({ data: z.string(), origin: z.url(), android_cert_sha256: z.string().nullish() }).parse(await Bun.file(configPath).json());
const port = z.coerce.number().int().min(0).max(65535).parse(portArg);
// Require a new directory. Never overwrite a live agent's gateway discovery files.
await mkdir(linkDir, { mode: 0o700 });
const token = randomBytes(32).toString("base64url");
const db = new Database(join(config.data, "portal.db"), { readwrite: true, create: false });
const { agent, site } = startChat(db, new URL(config.origin), token, port, 0, config.android_cert_sha256 ?? undefined);
await writeFile(join(linkDir, "local-token"), token, { mode: 0o600 });
await writeFile(join(linkDir, "local-url"), `http://127.0.0.1:${agent.port}\n`, { mode: 0o600 });
console.log(`http://127.0.0.1:${site.port}`);
