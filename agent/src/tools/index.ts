import type { AppConfig } from "../config/index.ts";
import type { SessionStore } from "../db/sessions.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { ToolContext } from "../providers/types.ts";
import type { SkillsStore } from "../skills/store.ts";
import type { SecretsVault } from "../vault/vault.ts";
import { BrowserSessions, createBrowserTools } from "./browser.ts";
import { createComputerUseTools } from "./computer_use.ts";
import { type CronJob, createCronTools } from "./cron.ts";
import { CodeWorkerPool, createExecuteCodeTools } from "./execute_code.ts";
import { createFileTools } from "./files.ts";
import { createGroupTools, type PortalApiCall } from "./groups.ts";
import { createImageGenTools } from "./image_gen.ts";
import { createMemoryTools } from "./memory.ts";
import { createMcpSignInTools, type McpSignInHost } from "./mcp-signin.ts";
import { createMessagingTools, type SendMessageFn } from "./messaging.ts";
import { createPrTools } from "./prs.ts";
import { type RegisteredTool, ToolRegistry } from "./registry.ts";
import { createSecretTools, type SecretRequest } from "./secrets.ts";
import { createSessionTools } from "./sessions.ts";
import { createSkillTools } from "./skills.ts";
import { type ProcessExit, TerminalManager, createTerminalTools } from "./terminal.ts";
import { createTodoTools } from "./todo.ts";
import { createVisionTools } from "./vision.ts";
import { createWebTools } from "./web.ts";

export { ToolRegistry, defineTool, isContentResult, type ContentResult, type RegisteredTool } from "./registry.ts";

/** Tools that load on demand through tool_search instead of being sent with every request. */
const DEFERRED = new Set([
  "browser_vault",
  "computer_use",
  "cronjob_manage",
  "image_generate",
  "session_search",
  "process_manage",
  "todo_list",
  "send_message",
  "mcp_signin",
  "group_list",
  "group_overview",
  "group_create",
  "group_update",
  "group_thread_update",
  "group_delete",
  "group_add",
  "group_remove",
  "pr_attach",
  "pr_detach",
  "pr_list",
]);

export type BuiltinToolDeps = {
  profileHome: string;
  config?: AppConfig;
  env?: Record<string, string | undefined>;
  memory?: MemoryStore;
  skills?: SkillsStore;
  sessions?: SessionStore;
  vault?: SecretsVault;
  portalDir?: string;
  portalApiCall?: PortalApiCall;
  onSecretRequest?: (req: SecretRequest, ctx: ToolContext) => void | Promise<void>;
  onSendMessage?: SendMessageFn;
  mcpSignIn?: McpSignInHost;
  runCronJob?: (job: CronJob, ctx: ToolContext) => Promise<unknown>;
  onProcessExit?: (exit: ProcessExit) => void;
};

export type BuiltinTools = {
  registry: ToolRegistry;
  terminal: TerminalManager;
  /** Kills background processes, code workers and any Chrome this process launched. */
  shutdown: () => void;
};

function optionalTools(deps: BuiltinToolDeps): RegisteredTool[] {
  const out: RegisteredTool[] = [];
  if (deps.memory) out.push(...createMemoryTools(deps.memory));
  if (deps.skills) out.push(...createSkillTools(deps.skills));
  if (deps.sessions) out.push(...createSessionTools(deps.sessions));
  if (deps.vault) out.push(...createSecretTools({ vault: deps.vault, onSecretRequest: deps.onSecretRequest }));
  if (deps.onSendMessage) out.push(...createMessagingTools(deps.onSendMessage));
  if (deps.mcpSignIn) out.push(...createMcpSignInTools(deps.mcpSignIn));
  if (deps.portalDir || deps.portalApiCall) {
    const portalDeps = { portalDir: deps.portalDir ?? "", call: deps.portalApiCall };
    out.push(...createGroupTools(portalDeps), ...createPrTools(portalDeps));
  }
  return out;
}

export function createBuiltinTools(deps: BuiltinToolDeps): BuiltinTools {
  const registry = new ToolRegistry();
  const env = deps.env ?? process.env;
  const terminal = new TerminalManager({ profileHome: deps.profileHome, vault: deps.vault, defaultCwd: deps.config?.terminal?.cwd, onExit: deps.onProcessExit });
  const pool = new CodeWorkerPool();
  const browserSessions = new BrowserSessions();
  const browserCfg = deps.config?.browser ?? {};

  const tools = [
    ...createFileTools(),
    ...createTerminalTools(terminal),
    ...createWebTools({ profileHome: deps.profileHome, env }),
    ...createVisionTools(),
    ...createExecuteCodeTools({ registry, profileHome: deps.profileHome, pool }),
    ...createBrowserTools({
      profileHome: deps.profileHome,
      vault: deps.vault,
      sessions: browserSessions,
      endpoint: typeof browserCfg.cdp_url === "string" ? browserCfg.cdp_url : undefined,
      chromePath: typeof browserCfg.chrome_path === "string" ? browserCfg.chrome_path : undefined,
    }),
    ...createComputerUseTools({ profileHome: deps.profileHome }),
    ...createImageGenTools({ profileHome: deps.profileHome, env, config: deps.config?.image_gen }),
    ...createCronTools({ profileHome: deps.profileHome, runJob: deps.runCronJob }),
    ...createTodoTools(),
    ...optionalTools(deps),
  ];
  for (const tool of tools) registry.register({ ...tool, source: tool.source ?? "builtin", deferred: tool.deferred ?? DEFERRED.has(tool.name) });

  return {
    registry,
    terminal,
    shutdown: () => {
      terminal.shutdown();
      pool.shutdown();
      browserSessions.closeAll();
    },
  };
}
