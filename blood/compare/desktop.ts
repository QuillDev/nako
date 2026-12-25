/** Runs the calls desktop.py made with the TypeScript desktop tool: desktop.ts <rounds.json> <home> <config.json>. */
import "./offline.ts";
import { writeFileSync } from "node:fs";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { chatLiveness } from "../../portal/server/gateway/desktops/reaper.ts";
import { createDesktopTools } from "../../portal/server/gateway/tools/desktop.ts";
const [rounds, home, configFile] = process.argv.slice(2) as [string, string, string];
const real = globalThis.fetch;
globalThis.fetch = ((u: any, o: any) => { if (!String(u).startsWith("http://127.0.0.1:")) throw new Error(`blocked ${u}`); return real(u, o); }) as typeof fetch;
// The tool starts grim without a PATH, so the system's own would run instead of the pretend one.
const spawn = Bun.spawn, grim = Bun.which("grim")!;
if (!grim.startsWith(home.slice(0, home.lastIndexOf("/")))) throw new Error("the pretend grim isn't first on PATH");
(Bun as any).spawn = (cmd: string[], o: any) => spawn(cmd[0] === "grim" ? [grim, ...cmd.slice(1)] : cmd, o);
const config = await Bun.file(configFile).json(), store = new SessionStore(await openDatabase(":memory:")), ids: string[] = [];
for (const chat of ["0", "1"]) ids.push((await store.createSession({ source: "portal", chatId: chat })).id);
const r = new ToolRegistry();
r.registerAll(createDesktopTools({ rootHome: home, chats: chatLiveness(store), config: () => config }));
console.log(JSON.stringify(ids));
for (const [chat, args] of await Bun.file(rounds).json()) {
  if (chat === "write") { writeFileSync(args[0], args[1]); continue; }
  console.log(JSON.stringify(await r.call("desktop", args, { sessionId: ids[chat]!, accountId: "default", rootHome: home, cwd: home, platform: "portal", chatId: String(chat) })));
}
process.exit(0);
