import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { hasMediaLine, TEAM_EXPORT } from "../transcript/media.ts";
import { z } from "zod";
import { platformChat, type TurnRequest } from "../agent/runtime.ts";
import { isContentResult, type RegisteredTool } from "./registry.ts";
import { workspaceDefinitions } from "./team-local.ts";
import type { Workspace } from "./team-sandbox.ts";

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

export function teamWorkspaceTools(request: TurnRequest, files: Map<string, Buffer<ArrayBuffer>>, workspace: Workspace): RegisteredTool[] {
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
  return workspaceDefinitions().tools.map(tool => ({
    name: tool.name, parameters: tool.parameters,
    description: tool.name === "terminal" ? "Run bash in this chat's isolated /work. Public HTTPS, git clone/worktree, gh pr view and gh pr diff 'URL' for shared work repos (read-only; use team_open_pr for changes). Quote links including tracking parameters. No host access. Cwd, exports and files persist up to one hour, reset on uploads or idle eviction (15 min without jobs, sooner under load). Start local stacks with background=true; use process_manage to wait or stop. No exit notices or pty. Commands over 600s run in background." : tool.description,
    async execute(args, ctx) {
      if (!ctx.restricted || ctx.sessionId !== request.session.id || ctx.accountId !== request.accountId) {
        return { error: "Workspace access denied" };
      }
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, request.signal]) : request.signal;
      const result = await workspace.call(request, tool.name, args, signal);
      if (isContentResult(result)) {
        if (tool.name !== "vision_analyze") return { error: "Invalid workspace response" };
        return z.object({ content: z.tuple([
          z.object({ type: z.literal("text"), text: z.string() }),
          z.object({ type: z.literal("image"), mimeType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]), base64: z.base64().max(4_500_000) }),
        ]) }).parse(result);
      }
      if (tool.name !== "export_file") return result;
      const exported = z.object({ data: z.string() }).safeParse(result);
      if (exported.success) return stage(z.object({ path: z.string() }).parse(args).path, exported.data.data);
      return result;
    },
  }));
}
