import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { createExecuteCodeTools } from "./execute_code.ts";
import { createFileTools } from "./files.ts";
import { defineTool, ToolRegistry } from "./registry.ts";
import { createTerminalTools, TerminalManager } from "./terminal.ts";
import { createWebTools } from "./web.ts";
import { createVisionTools } from "./vision.ts";

// The normal coding tools. Their handlers run only in the guest; the parent uses the schemas.
export function workspaceDefinitions() {
  const rootHome = "/work";
  const registry = new ToolRegistry();
  const terminal = new TerminalManager({ rootHome });
  const tools = [
    ...createTerminalTools(terminal), ...createFileTools(), ...createVisionTools(),
    ...createExecuteCodeTools({ rootHome, registry }),
    defineTool({
      name: "export_file",
      description: "Attach a file created in /work to your reply. Use a short filename without spaces. Put the returned MEDIA: line alone in the final answer. Up to 10 files, 8 MiB total.",
      parameters: z.strictObject({ path: z.string().min(1).max(4096) }),
      execute: async ({ path }) => {
        const resolved = Bun.spawnSync(["/usr/bin/realpath", "-e", "-z", "--", path]);
        if (!resolved.success) return { error: "File unavailable" };
        const file = resolved.stdout.toString().slice(0, -1);
        const stat = statSync(file);
        if (!file.startsWith("/work/") || !stat.isFile() || stat.size > 8 * 1024 ** 2) return { error: "Export a regular file in /work up to 8 MiB" };
        return { data: readFileSync(file).toString("base64") };
      },
    }),
  ];
  registry.registerAll([...tools, ...createWebTools({ rootHome, env: {} })]);
  return { tools, registry, terminal };
}
