import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { hasMediaLine, TEAM_EXPORT } from "../transcript/media.ts";
import { z } from "zod";
import { platformChat, type TurnRequest } from "../agent/runtime.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";
import { runInWorkspace } from "./team-sandbox.ts";

const filePath = z.string().min(1).max(4096);
const text = z.string().max(256_000);

// Only publish bytes staged by this turn. No path supplied by a model is ever opened on the host.
export function publishTeamFiles(request: TurnRequest, files: Map<string, Buffer<ArrayBuffer>>, reply: string) {
  for (const [path, bytes] of files) {
    const match = TEAM_EXPORT.exec(path);
    if (match?.[1] !== request.session.id || !hasMediaLine(reply, path)) files.delete(path);
    else if (request.session.source === "portal") {
      const root = join(request.rootHome, "team-exports", request.session.id);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const dir = join(root, match[2]!);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, match[3]!), bytes, { flag: "wx", mode: 0o600 });
    }
  }
  return platformChat(request.session.source) && files.size ? files : undefined;
}

export function teamWorkspaceTools(request: TurnRequest, files: Map<string, Buffer<ArrayBuffer>>): RegisteredTool[] {
  // A fresh closure per turn. Parallel tool calls must not overwrite one another's changes.
  let snapshot = "";
  let remaining = 8 * 1024 ** 2;
  function stage(path: string, data: string) {
    const name = basename(path);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(name)) return { error: "Use a short filename without spaces" };
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > remaining || files.size >= 10) return { error: "Export nonempty files, up to 10 and 8 MiB total" };
    const ref = `/team-exports/${request.session.id}/${crypto.randomUUID()}/${name}`;
    remaining -= bytes.length;
    files.set(ref, bytes);
    return { media: `MEDIA:${ref}` };
  }
  let queue = Promise.resolve();
  function tool<T extends z.ZodType>(name: string, description: string, parameters: T) {
    return defineTool({
      name, description, parameters,
      async execute(args, ctx) {
        if (!ctx.restricted || ctx.sessionId !== request.session.id || ctx.accountId !== request.accountId) {
          return { error: "Workspace access denied" };
        }
        const call = queue.then(async () => {
          const signal = ctx.signal ? AbortSignal.any([ctx.signal, request.signal]) : request.signal;
          const result = await runInWorkspace(request, { name, args }, snapshot, signal);
          if (result.snapshot !== undefined) snapshot = result.snapshot;
          if (name === "export_file") {
            const exported = z.object({ data: z.string() }).safeParse(result.response);
            if (exported.success) return stage(z.object({ path: filePath }).parse(args).path, exported.data.data);
          }
          return result.response;
        });
        queue = call.then(() => undefined, () => undefined);
        return call;
      },
    });
  }
  return [
    tool("export_file", "Attach a file created in /work to your reply. Use a short filename without spaces. Put the returned MEDIA: line alone in the final answer. Up to 10 files, 8 MiB total.",
      z.strictObject({ path: filePath })),
    tool("terminal", "Run Bash offline in /work. Regular files (up to 8 MiB total) persist across calls this turn only. No host, network or background jobs. Read-only uploads in /inputs. Python 3, csv, sqlite3, xlsx2csv FILE.xlsx [sheet name] (cached values), rg; try node, gcc, numpy, openpyxl if installed. 512 MiB memory, 64 KiB output. Check exit_code.",
      z.strictObject({ command: z.string().min(1).max(32_000), timeout: z.number().int().min(1).max(30).default(15) })),
    tool("execute_code", "Run Python 3 offline in /work. Print results to stdout. Shares files with terminal this turn, not variables. Uploads are read-only in /inputs. No tool bridge, host or network.",
      z.strictObject({ code: z.string().min(1).max(32_000), language: z.literal("python").default("python"), timeout_s: z.number().int().min(1).max(30).default(15) })),
    tool("read_file", "Read numbered lines of UTF-8 files or short PDFs (if gs installed) in /work or /inputs. Use terminal for binary files.",
      z.strictObject({ path: filePath, offset: z.number().int().min(1).default(1), limit: z.number().int().min(1).max(2000).default(2000) })),
    tool("write_file", "Create or replace a UTF-8 file in /work, creating parent directories.",
      z.strictObject({ path: filePath, content: text })),
    tool("patch", "Replace exact text in a /work file. Match must be unique unless replace_all is true.",
      z.strictObject({ path: filePath, old_string: text.min(1), new_string: text, replace_all: z.boolean().default(false) })),
    tool("search_files", "Search /work or /inputs with ripgrep by content (regex) or filename (glob).",
      z.strictObject({
        pattern: z.string().min(1).max(2000), path: filePath.default("."), target: z.enum(["content", "files"]).default("content"),
        file_glob: z.string().max(500).optional(), limit: z.number().int().min(1).max(1000).default(50),
      })),
  ];
}
