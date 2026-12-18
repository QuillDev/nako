import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { hasMediaLine, TEAM_EXPORT } from "../transcript/media.ts";
import { z } from "zod";
import { platformChat, type TurnRequest } from "../agent/runtime.ts";
import { defineTool } from "./registry.ts";

const filePath = z.string().min(1).max(4096);

// Only publish bytes staged by this turn. Never resolve paths from the reply itself.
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

function stageFile(request: TurnRequest, files: Map<string, Buffer<ArrayBuffer>>) {
  let remaining = 8 * 1024 ** 2;
  return (path: string, bytes: Buffer<ArrayBuffer>) => {
    const name = basename(path);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(name)) return { error: "Use a short filename without spaces" };
    if (!bytes.length || bytes.length > remaining || files.size >= 10) return { error: "Export nonempty files, up to 10 and 8 MiB total" };
    const ref = `/team-exports/${request.session.id}/${crypto.randomUUID()}/${name}`;
    remaining -= bytes.length;
    files.set(ref, bytes);
    return { media: `MEDIA:${ref}` };
  };
}

export function coworkerExport(request: TurnRequest, files: Map<string, Buffer<ArrayBuffer>>) {
  const stage = stageFile(request, files);
  return defineTool({
    name: "export_file", description: "Attach a finished deliverable by absolute path. Include its returned MEDIA: line in the final answer. Up to 10 files, 8 MiB total.",
    parameters: z.strictObject({ path: filePath }),
    async execute({ path }) {
      const file = Bun.file(path);
      if (!path.startsWith("/") || !(await file.stat()).isFile() || file.size > 8 * 1024 ** 2) return { error: "Choose a regular file up to 8 MiB" };
      return stage(path, Buffer.from(await file.arrayBuffer()));
    },
  });
}
