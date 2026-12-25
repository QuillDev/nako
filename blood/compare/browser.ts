/** Runs the calls browser.py made with the TypeScript browser tools: browser.ts <calls.json> <home> <config.json>. */
import "./offline.ts";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { SecretsVault } from "../../agent/src/vault/vault.ts";
import { writeFileSync } from "node:fs";
import { createBuiltinTools } from "../../portal/server/gateway/tools/index.ts";
const [calls, home, configFile] = process.argv.slice(2) as [string, string, string];
const real = globalThis.fetch;
globalThis.fetch = ((url: any, o: any) => { if (!String(url).startsWith("http://127.0.0.1:")) throw new Error(`blocked ${url}`); return real(url, o); }) as typeof fetch;
const vault = new SecretsVault(home);
const config = await Bun.file(configFile).json();
if (calls === "make") { vault.put("DEMO_KEY", "made-up-value-123", { note: "demo" }); vault.close(); process.exit(0); }
const sessions = new SessionStore(await openDatabase(":memory:"));
const s = await sessions.createSession({ source: "portal", chatId: "c" });
const tools = createBuiltinTools({ rootHome: home, vault, sessions, config, liveConfig: async () => config });
for (const round of await Bun.file(calls).json()) {
  if (round.write) { writeFileSync(round.write[0], round.write[1]); continue; }
  const said = await Promise.all(round.map(([name, args]: [string, object]) => tools.registry.call(name, args, { sessionId: s.id, accountId: "default", rootHome: home, cwd: home, platform: "portal", chatId: "c" })));
  console.log(JSON.stringify(said));
}
tools.shutdown();
process.exit(0);
