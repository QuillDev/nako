/** Members' own ERP account: its tools, and which shared servers it replaces. */
import { join } from "node:path";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { McpConnection, type McpToolInfo } from "../../../../agent/src/mcp/client.ts";
import { mcpToolName, type ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { DEFAULT_ERP_SERVER_NAME } from "../docs/erp.ts";
import { deliverErpWrite, isErpWrite } from "./erp-write.ts";
import type { MemberService } from "./member-services.ts";
import type { Delegation } from "./types.ts";
import { workErp } from "./work-erp.ts";

const personalErpToolNames = [
  "search_operations", "describe_operation", "read", "search_context", "read_context", "write",
  "context_history", "write_context", "edit_context", "share_context", "link_context",
];

/** Register a teammate's personal ERP MCP tools under the same mcp__<server>__<tool> names as the host. */
export function personalErpTools(ctx: Delegation, module: ModuleMcpServer): RegisteredTool[] {
  const server = module.config;
  if (!server?.url) return [];
  const endpoint = new URL(server.url);
  const name = module.name;
  const connect = async <T>(use: (connection: McpConnection) => Promise<T>, signal?: AbortSignal, writing = false) => {
    const transport = writing && module.writeFetch ? module.writeFetch(ctx.checkWrite ?? ctx.check) : module.fetch;
    const home = ctx.runtime.rootHome;
    const connection = new McpConnection(name, { ...server, auth: "header" }, {
      tokenDir: join(home, "mcp-tokens"), env: {},
      fetch: async (target, init) => {
        if (writing && !module.writeFetch) await ctx.checkWrite?.();
        await ctx.check();
        const combined = signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal;
        combined?.throwIfAborted();
        return (transport ?? fetch)(target, { ...init, redirect: "error", signal: combined });
      },
    });
    try {
      await connection.connect();
      return await use(connection);
    } finally { await connection.close(); }
  };
  let catalog: Promise<McpToolInfo[]> | undefined;
  const discover = async () => {
    const deadline = AbortSignal.timeout(4000);
    const listed = await Promise.race([
      connect(connection => connection.listTools(), deadline),
      new Promise<McpToolInfo[]>(resolve => deadline.addEventListener("abort", () => resolve([]), { once: true })),
    ]);
    await ctx.check();
    return listed;
  };
  return personalErpToolNames.map(tool => {
    const run = (args: Record<string, unknown>, signal?: AbortSignal) => {
      if (isErpWrite(tool, args)) {
        return deliverErpWrite(ctx, endpoint.origin, args,
          () => connect(connection => connection.callTool(tool, args, signal), signal, true), tool);
      }
      return connect(connection => connection.callTool(tool, args, signal), signal);
    };
    return defineTool({
      name: mcpToolName(name, tool), source: `mcp:${name}`, deferred: true, description: "",
      parameters: z.record(z.string(), z.unknown()),
      loadMetadata: async () => {
        catalog ??= discover();
        const info = (await catalog.catch(() => [])).find(t => t.name === tool);
        if (!info) return { description: `${tool} in ERP. Check your connection.`, inputSchema: { type: "object" } };
        return { description: info.description || `${tool} from MCP server ${name}`, inputSchema: info.inputSchema };
      },
      execute: (args, caller) => run(args, caller.signal),
    });
  });
}

function alias(config: AppConfig) {
  const name = config.modules?.drive_sync?.settings?.erp_server;
  return typeof name === "string" && name ? name : undefined;
}

export const erpMember: MemberService = {
  servers: config => [DEFAULT_ERP_SERVER_NAME, alias(config) ?? []].flat(),
  matches: ({ url }) => /\/erp-gpt\/mcp\/?$/.test((url && URL.parse(url)?.pathname) || ""),
  tools: (ctx, { authorize, reject }, config) => personalErpTools(ctx, workErp(ctx, authorize, reject, alias(config))),
};
