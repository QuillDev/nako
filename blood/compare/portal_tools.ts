/** Runs the TypeScript's group, preset and thread tools against a server's private API, for server.py: bun portal_tools.ts <folder with local-url and local-token> <calls.json> <session>. */
import "./offline.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { createGroupTools } from "../../portal/server/gateway/tools/groups.ts";
const [portalDir, path, sessionId] = process.argv.slice(2) as [string, string, string];
const r = new ToolRegistry();
for (const t of createGroupTools({ portalDir })) r.register(t);
const out: unknown[] = [];
for (const [name, args] of await Bun.file(path).json()) out.push(await r.call(name, args, { sessionId, accountId: "default", rootHome: portalDir, cwd: portalDir, platform: "portal" }));
console.log(JSON.stringify(out));
process.exit(0);
