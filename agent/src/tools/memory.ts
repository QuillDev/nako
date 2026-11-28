import { z } from "zod";
import type { MemoryStore } from "../memory/store.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const OperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), content: z.string().min(1) }),
  z.object({ action: z.literal("patch"), old_text: z.string().min(1), content: z.string() }),
  z.object({ action: z.literal("remove"), old_text: z.string().min(1) }),
]);

export function createMemoryTools(store: MemoryStore): RegisteredTool[] {
  return [
    defineTool({
      name: "memory",
      description:
        "Save durable facts to persistent memory. All changes to one target go in one call as an operations array; the batch applies atomically and the character limit is checked on the final result. Targets: 'user' (who the user is) and 'memory' (your notes).",
      parameters: z.object({
        target: z.enum(["memory", "user"]),
        operations: z.array(OperationSchema).min(1),
      }),
      execute: async ({ target, operations }) => {
        const result = store.apply(target, operations);
        return {
          success: true,
          target,
          entries: result.entries.length,
          usage: `${Math.round((result.chars / result.limit) * 100)}% — ${result.chars}/${result.limit} chars`,
        };
      },
    }),
  ];
}
