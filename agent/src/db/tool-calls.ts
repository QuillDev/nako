import { z } from "zod";
import { parseJsonObject } from "../providers/http.ts";
import type { ToolCall } from "../providers/types.ts";

const StoredCall = z.object({
  id: z.string().optional(),
  call_id: z.string().optional(),
  name: z.string().optional(),
  arguments: z.unknown().optional(),
  signature: z.string().optional(),
  function: z.object({ name: z.string().optional(), arguments: z.unknown().optional() }).optional(),
});

function decodeArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") return parseJsonObject(raw);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/** Both Bun's flat calls and imported function calls are stored in the same SQLite column. */
export function storedToolCalls(raw: string | null): ToolCall[] {
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const calls: ToolCall[] = [];
  for (const entry of parsed) {
    const result = StoredCall.safeParse(entry);
    if (!result.success) continue;
    const call = result.data;
    const id = call.id || call.call_id;
    if (!id) continue;
    calls.push({
      id,
      name: call.function?.name ?? call.name ?? "",
      arguments: decodeArguments(call.function?.arguments ?? call.arguments),
      ...(call.signature ? { signature: call.signature } : {}),
    });
  }
  return calls;
}
