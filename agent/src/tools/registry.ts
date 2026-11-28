import { z } from "zod";
import type { ContentPart, ToolContext, ToolDefinition, ToolSchemaSpec } from "../providers/types.ts";

/** A tool as the registry holds it. `jsonSchema` overrides the Zod-derived schema (MCP tools ship their own). */
export type RegisteredTool = ToolDefinition & { jsonSchema?: Record<string, unknown> };

/** A tool result that carries content parts (images) instead of plain JSON. */
export type ContentResult = { content: ContentPart[] };

export function isContentResult(value: unknown): value is ContentResult {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { content?: unknown }).content) &&
    (value as { content: unknown[] }).content.every(
      (p) => typeof p === "object" && p !== null && "type" in p && (p.type === "text" || p.type === "image"),
    )
  );
}

export function defineTool<T extends z.ZodType>(def: ToolDefinition<T> & { jsonSchema?: Record<string, unknown> }): RegisteredTool {
  return def as unknown as RegisteredTool;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const META_TOOLS = new Set(["tool_search", "tool_describe", "tool_call"]);

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  constructor() {
    for (const tool of this.#metaTools()) this.#tools.set(tool.name, tool);
  }

  register(tool: RegisteredTool): void {
    if (META_TOOLS.has(tool.name)) throw new Error(`"${tool.name}" is reserved`);
    this.#tools.set(tool.name, tool);
  }

  registerAll(tools: readonly RegisteredTool[]): void {
    for (const tool of tools) this.register(tool);
  }

  unregister(name: string): boolean {
    if (META_TOOLS.has(name)) return false;
    return this.#tools.delete(name);
  }

  /** Removes every tool registered with this `source` (e.g. one MCP server). */
  unregisterSource(source: string): number {
    let removed = 0;
    for (const [name, tool] of this.#tools) {
      if (tool.source === source && !META_TOOLS.has(name)) {
        this.#tools.delete(name);
        removed++;
      }
    }
    return removed;
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name);
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  list(filter?: { deferred?: boolean }): RegisteredTool[] {
    const all = [...this.#tools.values()].filter((t) => !META_TOOLS.has(t.name));
    if (filter?.deferred === undefined) return all;
    return all.filter((t) => Boolean(t.deferred) === filter.deferred);
  }

  jsonSchema(tool: RegisteredTool): Record<string, unknown> {
    if (tool.jsonSchema) return tool.jsonSchema;
    const schema = z.toJSONSchema(tool.parameters, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete schema.$schema;
    return schema;
  }

  spec(tool: RegisteredTool): ToolSchemaSpec {
    return { name: tool.name, description: tool.description, inputSchema: this.jsonSchema(tool) };
  }

  /** Tool definitions sent to the model: every eager tool, plus the discovery meta-tools when anything is deferred. */
  specs(): ToolSchemaSpec[] {
    const eager = this.list({ deferred: false }).map((t) => this.spec(t));
    const deferred = this.list({ deferred: true });
    if (deferred.length === 0) return eager;
    const catalog = deferred
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((t) => `- ${t.name}: ${firstLine(t.description)}`)
      .join("\n");
    const meta = this.#metaTools().map((t) => this.spec(t));
    meta[0] = {
      ...meta[0]!,
      description: `${meta[0]!.description}\n\nDeferred tool catalog (load schemas via tool_describe, invoke via tool_call):\n${catalog}`,
    };
    return [...eager, ...meta];
  }

  search(query: string, limit = 5): RegisteredTool[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const scored: Array<{ tool: RegisteredTool; score: number }> = [];
    for (const tool of this.list({ deferred: true })) {
      const name = tool.name.toLowerCase().replaceAll(/[_-]+/g, " ");
      const haystack = `${name} ${tool.description.toLowerCase()} ${(tool.source ?? "").toLowerCase()}`;
      if (!words.every((w) => haystack.includes(w))) continue;
      const score = words.reduce((s, w) => s + (name.includes(w) ? 2 : 1), 0);
      scored.push({ tool, score });
    }
    return scored
      .toSorted((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, limit)
      .map((s) => s.tool);
  }

  /**
   * Validates `args` against the tool's schema and runs it. Never throws: unknown tools,
   * invalid input and execution failures come back as `{ error }` for the model to read.
   */
  async call(name: string, args: unknown, ctx: ToolContext): Promise<unknown> {
    const tool = this.#tools.get(name);
    if (!tool) return { error: `Unknown tool "${name}"` };
    const parsed = tool.parameters.safeParse(args ?? {});
    if (!parsed.success) {
      return { error: `Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}` };
    }
    try {
      return await tool.execute(parsed.data, ctx);
    } catch (err) {
      return { error: errorMessage(err) };
    }
  }

  #metaTools(): RegisteredTool[] {
    return [
      defineTool({
        name: "tool_search",
        description:
          "Search the deferred tools by keyword. One query per capability (service + action + object keywords); every word must match tool text.",
        source: "core",
        parameters: z.object({
          queries: z.array(z.string()).min(1),
          limit: z.number().int().min(1).max(50).default(5),
        }),
        execute: async ({ queries, limit }) => ({
          results: queries.map((query) => ({
            query,
            tools: this.search(query, limit).map((t) => ({ name: t.name, description: firstLine(t.description) })),
          })),
        }),
      }),
      defineTool({
        name: "tool_describe",
        description: "Load the full JSON schemas for deferred tools returned by tool_search.",
        source: "core",
        parameters: z.object({ names: z.union([z.string(), z.array(z.string())]) }),
        execute: async ({ names }) => {
          const list = typeof names === "string" ? [names] : names;
          return {
            tools: list.map((n) => {
              const tool = this.#tools.get(n);
              return tool ? this.spec(tool) : { name: n, error: "Unknown tool" };
            }),
          };
        },
      }),
      defineTool({
        name: "tool_call",
        description: "Invoke deferred tools. `calls` is an array of {name, arguments}; results come back in order.",
        source: "core",
        parameters: z.object({
          calls: z
            .array(z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) }))
            .min(1),
        }),
        execute: async ({ calls }, ctx) => {
          const results: unknown[] = [];
          for (const c of calls) {
            results.push(
              META_TOOLS.has(c.name)
                ? { error: `"${c.name}" cannot be called through tool_call` }
                : await this.call(c.name, c.arguments, ctx),
            );
          }
          return { results };
        },
      }),
    ];
  }
}
