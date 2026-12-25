/** Runs the commands in secrets.py with the TypeScript terminal, to compare with `secrets` in secrets.blood. `make` writes the vault both read. */
import "./offline.ts";
import { Fernet } from "../../agent/src/vault/fernet.ts";
import { SecretsVault } from "../../agent/src/vault/vault.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { registerBuiltinTools } from "../../agent/src/tools/core.ts";
import { createSecretTools } from "../../agent/src/tools/secrets.ts";
import { TerminalManager, createTerminalTools } from "../../agent/src/tools/terminal.ts";
const [mode, file, home, cwd] = process.argv.slice(2) as [string, string, string, string];
if (mode === "open") { console.log(JSON.stringify((await Bun.file(file).text()).trim().split("\n").map(l => { const [k, v] = JSON.parse(l); return new Fernet(k).decrypt(v).toString("utf8"); }))); process.exit(0); }
const vault = new SecretsVault(home);
const given = JSON.parse(await Bun.file(file).text());
if (mode === "make") { for (const [k, v] of Object.entries(given)) vault.put(k, v as string, k === "SHORT" ? { note: "door é code", origin: "agent" } : undefined); vault.close(); process.exit(0); }
const notices: string[][] = [];
const r = new ToolRegistry();
const terminal = new TerminalManager({ rootHome: home, vault, onExit: e => notices.push([e.sessionId, e.chatId ?? "", e.text]) });
registerBuiltinTools(r, [...createTerminalTools(terminal), ...createSecretTools({ vault })]);
for (const [name, args, wait] of given) {
  if (name === "notices") { console.log(JSON.stringify(notices.splice(0))); continue; }
  if (name === "log") {
    // As AgentFacade.processes and processLog do.
    const of = (s: string) => terminal.list().filter(p => p.sessionId === s);
    const log = terminal.log(terminal.get(args)!);
    console.log(JSON.stringify([of("s").length, of("other").length, log.split("\n").slice(-2).join("\n"), log.length, null]));
    continue;
  }
  console.log(JSON.stringify(await r.call(name, args, { sessionId: "s", accountId: "default", rootHome: home, cwd, platform: "portal", chatId: "c" })));
  await Bun.sleep(wait);
}
console.log(JSON.stringify(notices));
process.exit(0);
