import { z } from "zod";
import { defineTool, type RegisteredTool } from "./registry.ts";

const StatusSchema = z.enum(["pending", "in_progress", "completed", "cancelled"]);

const TodoInputSchema = z.object({
  id: z.string().min(1),
  content: z.string().min(1).optional(),
  status: StatusSchema.optional(),
});

export type Todo = { id: string; content: string; status: z.infer<typeof StatusSchema> };

export function createTodoTools(): RegisteredTool[] {
  const lists = new Map<string, Todo[]>();
  return [
    defineTool({
      name: "todo_list",
      description:
        "Track a task list for multi-step work in this session. Pass todos to replace the list, or merge=true to update/add items by id. Call with no todos to read it.",
      parameters: z.object({
        todos: z.array(TodoInputSchema).optional(),
        merge: z.boolean().default(false),
      }),
      execute: async ({ todos, merge }, ctx) => {
        let current = lists.get(ctx.sessionId) ?? [];
        if (todos) {
          const byId = new Map(merge ? current.map((t) => [t.id, t]) : []);
          for (const t of todos) {
            const prev = byId.get(t.id);
            const content = t.content ?? prev?.content;
            if (!content) return { error: `Todo ${t.id} needs content` };
            byId.set(t.id, { id: t.id, content, status: t.status ?? prev?.status ?? "pending" });
          }
          current = [...byId.values()];
          lists.set(ctx.sessionId, current);
        }
        const count = (s: Todo["status"]) => current.filter((t) => t.status === s).length;
        return {
          todos: current,
          summary: { pending: count("pending"), in_progress: count("in_progress"), completed: count("completed"), cancelled: count("cancelled") },
        };
      },
    }),
  ];
}
