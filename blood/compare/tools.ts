/** Runs the calls in tool-cases.json with the TypeScript tools, to compare with `tools` in tools.blood. */
import "./offline.ts";
import { createContextTools } from "../../portal/server/gateway/context.ts";
import { SkillsStore } from "../../agent/src/skills/store.ts";
import { createSkillTools } from "../../agent/src/tools/skills.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { registerBuiltinTools } from "../../agent/src/tools/core.ts";
import { createFileTools } from "../../agent/src/tools/files.ts";
import { createVisionTools } from "../../agent/src/tools/vision.ts";
import { TerminalManager, createTerminalTools } from "../../agent/src/tools/terminal.ts";
import { createMcpSignInTools } from "../../agent/src/tools/mcp-signin.ts";
import { createSecretTools } from "../../agent/src/tools/secrets.ts";
import { createExecuteCodeTools } from "../../agent/src/tools/execute_code.ts";
import { createBrowserTools } from "../../portal/server/gateway/tools/browser.ts";
import { createComputerUseTools } from "../../portal/server/gateway/tools/computer_use.ts";
import { createWebTools } from "../../agent/src/tools/web.ts";
import { createTodoTools } from "../../agent/src/tools/todo.ts";
const [home, cwd] = [process.argv[2]!, process.argv[3]!];
// As a home without servers answers.
const noServers = { start: async (name: string) => ({ authorization_url: null, error: `No MCP server named "${name}"` }), finish: async () => "expired" };
const r = new ToolRegistry();
registerBuiltinTools(r, [...createFileTools(), ...createTerminalTools(new TerminalManager({ rootHome: home })), ...createTodoTools(), ...createSecretTools({} as any), ...createMcpSignInTools(noServers), ...createVisionTools(), ...createWebTools({ rootHome: home }), ...createExecuteCodeTools({ registry: r, rootHome: home }), ...createSkillTools(new SkillsStore(home)), ...createContextTools({ rootHome: home })]);
registerBuiltinTools(r, [...createBrowserTools({ rootHome: home }), ...createComputerUseTools({ rootHome: home })], new Set(["browser_vault", "computer_use"]));
console.log(JSON.stringify(r.specs()));
// A third item names another chat.
for (const [name, args, chat] of await Bun.file(import.meta.dir + "/tool-cases.json").json())
  console.log(JSON.stringify([name, await r.call(name, args, { sessionId: chat ?? "s", accountId: "default", rootHome: home, cwd })]));
process.exit(0);
