import type { AppConfig } from "../config/index.ts";
import type { AccessStore } from "../db/access.ts";
import type { SessionStore } from "../db/sessions.ts";
import type { ToolContext } from "../providers/types.ts";
import type { SkillsStore } from "../skills/store.ts";
import type { SecretsVault } from "../vault/vault.ts";
import { createAccessTools } from "./access.ts";
import { BrowserSessions, createBrowserTools } from "./browser.ts";
import { createCommentWatchTools } from "./comment-watch.ts";
import { createComputerUseTools } from "./computer_use.ts";
import { createDesktopTools } from "./desktop.ts";
import { DesktopManager } from "../desktops/manager.ts";
import { desktopsConfig } from "../desktops/reaper.ts";
import { getRootHome } from "../config/index.ts";
import { type CronJob, createCronTools } from "./cron.ts";
import { createContextTools } from "./context.ts";
import { CodeWorkerPool, createExecuteCodeTools } from "./execute_code.ts";
import { createFileTools } from "./files.ts";
import { createGroupTools, type PortalApiCall } from "./groups.ts";
import { createLocationTools } from "./location.ts";
import { createImageGenTools } from "./image_gen.ts";
import { createMessageLogTools } from "./message-log.ts";
import { createMcpSignInTools, type McpSignInHost } from "./mcp-signin.ts";
import { createMessagingTools, type SendMessageFn, type SlackActions } from "./messaging.ts";
import { type RegisteredTool, ToolRegistry } from "./registry.ts";
import { createSecretTools, type SecretRequest } from "./secrets.ts";
import { createSessionTools } from "./sessions.ts";
import { createSkillTools } from "./skills.ts";
import { type ProcessExit, TerminalManager, createTerminalTools } from "./terminal.ts";
import { createTodoTools } from "./todo.ts";
import { createVisionTools } from "./vision.ts";
import { createWakeTools } from "./wake.ts";
import { createWebTools } from "./web.ts";

export { ToolRegistry, defineTool, isContentResult, type ContentResult, type RegisteredTool } from "./registry.ts";

/** Tools that load on demand through tool_search instead of being sent with every request. */
const DEFERRED = new Set([
  "access_manage",
  "comment_watch",
  "browser_vault",
  "computer_use",
  "desktop",
  "cronjob_manage",
  "image_generate",
  "session_search",
  "message_log",
  "process_manage",
  "todo_list",
  "send_message",
  "slack_message",
  "slack_file_download",
  "mcp_signin",
  "group_list",
  "group_overview",
  "group_create",
  "group_update",
  "group_thread_update",
  "group_delete",
  "group_add",
  "group_remove",
  "user_location",
  "wake_owner",
]);

export type BuiltinToolDeps = {
  profileHome: string;
  /** The Nako root desktops live under; defaults to $NAKO_BUN_HOME. */
  rootHome?: string;
  config?: AppConfig;
  liveConfig?: () => Promise<AppConfig> | AppConfig;
  env?: Record<string, string | undefined>;
  providerKey?: (name: string) => string | undefined;
  skills?: SkillsStore;
  sessions?: SessionStore;
  access?: AccessStore;
  /** The SQLite file chats are kept in; search_context searches chats, Slack and Discord only when set. */
  historyPath?: string;
  vault?: SecretsVault;
  portalDir?: string;
  portalApiCall?: PortalApiCall;
  onSecretRequest?: (req: SecretRequest, ctx: ToolContext) => void | Promise<void>;
  onSendMessage?: SendMessageFn;
  slackActions?: () => SlackActions | null;
  mcpSignIn?: McpSignInHost;
  runCronJob?: (job: CronJob, ctx: ToolContext) => Promise<unknown>;
  listPresets?: (profile: string) => Promise<{ id: string; name: string }[]>;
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
  if (deps.skills) out.push(...createSkillTools(deps.skills));
  if (deps.sessions) out.push(...createSessionTools(deps.sessions), ...createMessageLogTools(deps.sessions, deps.slackActions), ...createCommentWatchTools({ sessions: deps.sessions }));
  if (deps.access && deps.sessions) out.push(...createAccessTools({ access: deps.access, sessions: deps.sessions }));
  if (deps.vault) out.push(...createSecretTools({ vault: deps.vault, onSecretRequest: deps.onSecretRequest }));
  if (deps.onSendMessage) out.push(...createMessagingTools(deps.onSendMessage, deps.slackActions));
  if (deps.mcpSignIn) out.push(...createMcpSignInTools(deps.mcpSignIn));
  if (deps.portalDir || deps.portalApiCall) {
    const portalDeps = { portalDir: deps.portalDir ?? "", call: deps.portalApiCall, sessions: deps.sessions };
    out.push(...createGroupTools(portalDeps), ...createLocationTools(portalDeps), ...createWakeTools(portalDeps));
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
  const rootHome = deps.rootHome ?? getRootHome();
  const desktopConfig = async () => {
    try {
      return deps.liveConfig ? await deps.liveConfig() : deps.config;
    } catch {
      return deps.config;
    }
  };
  const desktopEndpoint = async (name: string) => {
    const manager = new DesktopManager(desktopsConfig(await desktopConfig()), rootHome);
    const desk = manager.read(name);
    if (!desk) return null;
    manager.touch(name);
    return `http://127.0.0.1:${desk.cdpPort}`;
  };

  const tools = [
    ...createFileTools(),
    ...createTerminalTools(terminal, deps.skills),
    ...createWebTools({ profileHome: deps.profileHome, env }),
    ...createVisionTools(),
    ...createExecuteCodeTools({ registry, profileHome: deps.profileHome, pool }),
    ...createBrowserTools({
      profileHome: deps.profileHome,
      vault: deps.vault,
      sessions: browserSessions,
      endpoint: typeof browserCfg.cdp_url === "string" ? browserCfg.cdp_url : undefined,
      chromePath: typeof browserCfg.chrome_path === "string" ? browserCfg.chrome_path : undefined,
      desktopEndpoint,
    }),
    ...createDesktopTools({ profileHome: deps.profileHome, rootHome, config: desktopConfig }),
    ...createComputerUseTools({ profileHome: deps.profileHome }),
    ...createImageGenTools({ profileHome: deps.profileHome, env, providerKey: deps.providerKey, config: deps.config?.image_gen }),
    ...createCronTools({ profileHome: deps.profileHome, runJob: deps.runCronJob, listPresets: deps.listPresets }),
    ...createContextTools({ profileHome: deps.profileHome, env, path: deps.historyPath, sessions: deps.sessions, access: deps.access }),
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
