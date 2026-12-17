import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { publishTeamFiles } from "../../../../agent/src/tools/team-workspace.ts";
import type { TurnRequest } from "../runtime.ts";
import type { Origin } from "./request-source.ts";

const inputs = z.array(z.object({ name: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,119}$/), data: z.base64() })).max(10);

// Never resolve an attachment hint from chat text. Inputs came from the verified upload, before sandbox cleanup.
export async function workerInputs(store: SessionStore, home: string, session: string, origin: Origin, raw?: string) {
  const row = await store.db.selectFrom("messages").select("prompt_images").where("session_id", "=", session)
    .where("id", "=", origin.message).where("role", "=", "user").where("sender_type", "=", "user").where("sender_id", "=", origin.user).executeTakeFirstOrThrow();
  const paths: string[] = [];
  if (raw) {
    const root = join(home, "attachments");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const { name, data } of inputs.parse(JSON.parse(raw))) {
      const path = join(root, `${randomUUID()}-${name}`);
      writeFileSync(path, Buffer.from(data, "base64"), { flag: "wx", mode: 0o600 });
      paths.push(path);
    }
  }
  return { promptImages: row.prompt_images ?? "[]", paths };
}

// Only explicit bytes, never host paths. Keep them outside the model prompt and the public response.
const attachments = z.array(z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/),
  data: z.string().min(1).max(350_000).describe("UTF-8 file contents. For binary files return a shareable link instead."),
})).max(5);
export const handback = z.strictObject({ message: z.string().trim().min(1).max(12_000), files: attachments.optional() });
export function resultFiles(raw: string | null) {
  if (!raw) return [];
  return (handback.parse(JSON.parse(raw)).files ?? []).map(file => ({
    filename: file.name, bytes: Buffer.from(file.data),
  }));
}

export function memberFiles(request: TurnRequest, raw: string, text: string) {
  const files = new Map<string, Buffer<ArrayBuffer>>();
  for (const { filename, bytes } of resultFiles(raw)) {
    const path = `/team-exports/${request.session.id}/${randomUUID()}/${filename}`;
    files.set(path, bytes);
    text += `\nMEDIA:${path}`;
  }
  publishTeamFiles(request, files, text);
  return text;
}
