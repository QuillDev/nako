/** The ERP as a made-up module, for replays: a member's own account, the shared servers it replaces and its tools. Nothing here is ever called. */
import { load } from "./checkout.ts";
const { provideMemberService } = await load("portal/server/gateway/delegation/member-services.ts");
const TOOLS = ["search_operations", "describe_operation", "read", "search_context", "read_context", "write", "context_history", "write_context", "edit_context", "share_context", "link_context"];
const name = (config: any) => String(config.modules?.drive_sync?.settings?.erp_server || "erp");
provideMemberService("erp", {
  servers: (config: any) => ["erp", name(config)],
  matches: (server: any) => /\/erp-gpt\/mcp\/?$/i.test((server.url && URL.parse(server.url)?.pathname) || ""),
  tools: (_ctx: unknown, _login: unknown, config: any) => TOOLS.map(tool => ({ name: `mcp__${name(config).replace(/[^A-Za-z0-9_]/g, "_")}__${tool}` })),
});
