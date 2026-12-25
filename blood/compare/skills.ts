/** Runs the skill calls in skills.py with the TypeScript tools and prints the system prompt, to compare with `skills` in skills.blood. */
import "./offline.ts";
import { buildSystemPrompt } from "../../agent/src/agent/prompt.ts";
import { SkillsStore } from "../../agent/src/skills/store.ts";
import { registerBuiltinTools } from "../../agent/src/tools/core.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { createSkillTools } from "../../agent/src/tools/skills.ts";
import { TerminalManager, createTerminalTools } from "../../agent/src/tools/terminal.ts";
const [cases, home, cwd] = process.argv.slice(2) as [string, string, string];
const skills = new SkillsStore(home);
const r = new ToolRegistry();
registerBuiltinTools(r, [...createTerminalTools(new TerminalManager({ rootHome: home }), skills), ...createSkillTools(skills)]);
console.log(JSON.stringify(r.specs().filter(s => s.name.startsWith("skill"))));
console.log(JSON.stringify(buildSystemPrompt({ rootHome: home, skills, extra: "The end." })));
for (const [name, args] of await Bun.file(cases).json())
  console.log(JSON.stringify(await r.call(name, args, { sessionId: "s", accountId: "default", rootHome: home, cwd })));
process.exit(0);
