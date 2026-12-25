/** Runs one scenario of agy.py through the TypeScript Antigravity client, to compare with `agy` in agy.blood. agy.py puts a fake `agy` on PATH. */
import "./offline.ts";
import { realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { AntigravityClient } from "../../agent/src/providers/gemini.ts";
import { SkillsStore } from "../../agent/src/skills/store.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { createSkillTools } from "../../agent/src/tools/skills.ts";
const [file, home, cwd] = process.argv.slice(2) as [string, string, string];
const { steps } = await Bun.file(file).json();
const client = new AntigravityClient({ command: Bun.which("agy")!, rootHome: home });
const registry = new ToolRegistry();
registry.registerAll(createSkillTools(new SkillsStore(home)).filter(t => t.name === "skills_list" || t.name === "skill_view"));
const tools = registry.list().map(t => registry.spec(t));
// The same rule as #readKey in facade.ts, which is private.
function readKey(title: string, args: Record<string, unknown>) {
  const [field] = Object.keys(args), path = args[field!];
  if ((field !== "path" && field !== "AbsolutePath") || Object.keys(args).length !== 1 || typeof path !== "string" || path.split(/[\\/]/).some(p => p.startsWith("."))) return;
  try {
    const at = resolve(cwd, path);
    if (!at.startsWith(resolve(cwd) + sep) || realpathSync(at) !== at) return;
    const s = statSync(at, { bigint: true });
    if (s.isFile()) return JSON.stringify([title, args, at, String(s.dev), String(s.ino), String(s.ctimeNs)]);
  } catch { /* Asked about like any other. */ }
}
for (const step of steps) {
  const stop = new AbortController(), events: unknown[] = [], asks: unknown[] = [], started = Date.now();
  if (step.stop) setTimeout(() => stop.abort(), step.stop);
  const agentHost = step.host ? {
    cwd, nativeTools: step.host === "native", tools,
    execute: (name: string, args: Record<string, unknown>, signal: AbortSignal) => registry.call(name, args, { sessionId: step.request.sessionId ?? "", accountId: "default", rootHome: home, cwd, signal }),
    approve: async (title: string, args: Record<string, unknown>, signal: AbortSignal, reads?: Set<string>) => {
      const key = reads ? readKey(title, args) : undefined;
      if (key && reads!.has(key)) return true;
      asks.push([title, JSON.stringify(args), key ? ["once", "thread_read", "deny"] : ["once", "deny"]]);
      if (!step.answer) await new Promise((_, no) => signal.addEventListener("abort", no));
      if (step.answer === "thread_read" && key && readKey(title, args) === key) { reads!.add(key); return true; }
      return step.answer === "once";
    },
  } : undefined;
  let error: unknown = null;
  try {
    for await (const e of client.stream({ ...step.request, tools: agentHost ? tools : step.request.tools, agentHost, signal: stop.signal })) events.push(structuredClone(e)); // The client fills in a call's arguments later.
  } catch (e: any) { error = stop.signal.aborted ? "stopped" : [e.name === "ProviderHttpError" ? e.status : 0, e.message]; }
  console.log(JSON.stringify([events, error, asks, Date.now() - started]));
}
await client.close();
process.exit(0);
