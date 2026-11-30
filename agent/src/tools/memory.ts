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
        "Save a standing rule or preference to the profile sent with every conversation: who the user is, how they want things done, what needs their OK. Never commands, paths, ids, hosts or how-tos: those go in a skill (skill_manage), which loads only when a task needs it. All changes go in one call as an operations array; the batch applies atomically and the character limit is checked on the final result.",
      parameters: z.object({ operations: z.array(OperationSchema).min(1) }),
      execute: async ({ operations }) => {
        const result = store.apply(operations);
        return {
          success: true,
          entries: result.entries.length,
          usage: `${Math.round((result.chars / result.limit) * 100)}% — ${result.chars}/${result.limit} chars`,
        };
      },
    }),
  ];
}
