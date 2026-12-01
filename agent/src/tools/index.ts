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

export function createBuiltinTools(deps: BuiltinToolDeps): BuiltinTools {
  const registry = new ToolRegistry();
  const env = deps.env ?? process.env;
  const terminal = new TerminalManager({ profileHome: deps.profileHome, vault: deps.vault, defaultCwd: deps.config?.terminal?.cwd, onExit: deps.onProcessExit });
  const pool = new CodeWorkerPool();
  const browserSessions = new BrowserSessions();
  const browserCfg = deps.config?.browser ?? {};

  // The same toolset name controls profile selection and the provider's native-tool filter.
  function add(toolset: string, tools: RegisteredTool[], deferred = false) {
    for (const tool of tools) registry.register({ ...tool, toolset, source: tool.source ?? "builtin", deferred: tool.deferred ?? deferred });
  }
  add("file", createFileTools());
  add("terminal", createTerminalTools(terminal));
  add("web", createWebTools({ profileHome: deps.profileHome, env }));
  add("vision", createVisionTools());
  add("code_execution", createExecuteCodeTools({ registry, profileHome: deps.profileHome, pool }));
  add("browser", createBrowserTools({
    profileHome: deps.profileHome, vault: deps.vault, sessions: browserSessions,
    endpoint: typeof browserCfg.cdp_url === "string" ? browserCfg.cdp_url : undefined,
    chromePath: typeof browserCfg.chrome_path === "string" ? browserCfg.chrome_path : undefined,
  }));
  add("computer_use", createComputerUseTools({ profileHome: deps.profileHome }), true);
  add("image_gen", createImageGenTools({ profileHome: deps.profileHome, env, config: deps.config?.image_gen }), true);
  add("cronjob", createCronTools({ profileHome: deps.profileHome, runJob: deps.runCronJob }), true);
  add("todo", createTodoTools(), true);
  if (deps.memory) add("memory", createMemoryTools(deps.memory));
  if (deps.skills) add("skills", createSkillTools(deps.skills));
  if (deps.sessions) add("session_search", createSessionTools(deps.sessions), true);
  if (deps.vault) add("secrets", createSecretTools({ vault: deps.vault, onSecretRequest: deps.onSecretRequest }));
  if (deps.onSendMessage) add("messaging", createMessagingTools(deps.onSendMessage), true);
  if (deps.mcpSignIn) add("connections", createMcpSignInTools(deps.mcpSignIn), true);
  if (deps.portalDir || deps.portalApiCall) {
    const portal = { portalDir: deps.portalDir ?? "", call: deps.portalApiCall };
    add("groups", createGroupTools(portal));
    add("prs", createPrTools(portal));
  }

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
