import type { AppConfig } from "../config/index.ts";
import type { SessionStore } from "../db/sessions.ts";
import type { ToolContext } from "../providers/types.ts";
import type { SkillsStore } from "../skills/store.ts";
import type { SecretsVault } from "../vault/vault.ts";
import { createCoreContextTools, type ContextPolicy } from "./context-core.ts";
import { CodeWorkerPool, createExecuteCodeTools } from "./execute_code.ts";
import { createFileTools } from "./files.ts";
import { createMcpSignInTools, type McpSignInHost } from "./mcp-signin.ts";
import { type RegisteredTool, ToolRegistry } from "./registry.ts";
import { createSecretTools, type SecretRequest } from "./secrets.ts";
import { createSessionTools } from "./sessions.ts";
import { createSkillTools } from "./skills.ts";
import { type ProcessExit, TerminalManager, createTerminalTools } from "./terminal.ts";
import { createTodoTools } from "./todo.ts";
import { createVisionTools } from "./vision.ts";
import { createWebTools } from "./web.ts";

/** Core tools that load on demand through tool_search instead of being sent with every request. */
const DEFERRED = new Set([
  "session_search",
  "process_manage",
  "todo_list",
  "mcp_signin",
]);

export type CoreToolDeps = {
  rootHome: string;
  config?: AppConfig;
  liveConfig?: () => Promise<AppConfig> | AppConfig;
  env?: Record<string, string | undefined>;
  providerKey?: (name: string) => string | undefined;
  skills?: SkillsStore;
  sessions?: SessionStore;
  /** The SQLite file chats are kept in; search_context searches chats only when set. */
  historyPath?: string;
  contextPolicy?: ContextPolicy;
  vault?: SecretsVault;
  onSecretRequest?: (req: SecretRequest, ctx: ToolContext) => void | Promise<void>;
  mcpSignIn?: McpSignInHost;
  listPresets?: () => Promise<{ id: string; name: string }[]>;
  onProcessExit?: (exit: ProcessExit) => void;
};

export type BuiltinTools = {
  registry: ToolRegistry;
  terminal: TerminalManager;
  /** Kills background processes, code workers and any Chrome this process launched. */
  shutdown: () => void;
};

/** Registers tools as builtins, deferring the ones named in `deferred`. */
export function registerBuiltinTools(registry: ToolRegistry, tools: readonly RegisteredTool[], deferred: ReadonlySet<string> = DEFERRED): void {
  for (const tool of tools) registry.register({ ...tool, source: tool.source ?? "builtin", deferred: tool.deferred ?? deferred.has(tool.name) });
}

function optionalTools(deps: CoreToolDeps): RegisteredTool[] {
  const out: RegisteredTool[] = [];
  if (deps.skills) out.push(...createSkillTools(deps.skills));
  if (deps.sessions) out.push(...createSessionTools(deps.sessions));
  if (deps.vault) out.push(...createSecretTools({ vault: deps.vault, onSecretRequest: deps.onSecretRequest }));
  if (deps.mcpSignIn) out.push(...createMcpSignInTools(deps.mcpSignIn));
  return out;
}

/** Build a registry for one workspace. Only its own resource providers can supply tools. */
export function coreRegistry(resources: (registry: ToolRegistry) => RegisteredTool[], guard?: (tool: RegisteredTool) => RegisteredTool) {
  const registry = new ToolRegistry();
  const tools = [...resources(registry), ...createTodoTools()];
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error("Duplicate workspace tool");
  registerBuiltinTools(registry, guard ? tools.map(guard) : tools);
  return registry;
}

/** The tools a standalone agent has with no Portal: files, shell, web, vision, code, skills, chats and secrets. */
export function createCoreTools(deps: CoreToolDeps): BuiltinTools {
  const env = deps.env ?? process.env;
  const terminal = new TerminalManager({ rootHome: deps.rootHome, vault: deps.vault, defaultCwd: deps.config?.terminal?.cwd, onExit: deps.onProcessExit });
  const pool = new CodeWorkerPool();

  const registry = coreRegistry(tools => [
    ...createFileTools(),
    ...createTerminalTools(terminal, deps.skills),
    ...createWebTools({ rootHome: deps.rootHome, env }),
    ...createVisionTools(),
    ...createExecuteCodeTools({ registry: tools, rootHome: deps.rootHome, pool }),
    ...createCoreContextTools({ rootHome: deps.rootHome, env, path: deps.historyPath, policy: deps.contextPolicy }),
    ...optionalTools(deps),
  ]);

  return {
    registry,
    terminal,
    shutdown: () => {
      terminal.shutdown();
      pool.shutdown();
    },
  };
}
