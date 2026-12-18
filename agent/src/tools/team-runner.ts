import { workspaceDefinitions } from "./team-local.ts";

if (process.getuid?.() !== 65534 || process.cwd() !== "/work") throw Error();
const { registry, terminal } = workspaceDefinitions();
const context = { restricted: true, rootHome: "/work", cwd: "/work", accountId: "workspace", sessionId: "workspace" };
for await (const line of console) {
  const { name, args } = JSON.parse(line);
  const result = await registry.call(name, args, context);
  console.log(JSON.stringify({ result, busy: terminal.list().some(job => job.exitCode === null) }));
}
process.exit(0);
