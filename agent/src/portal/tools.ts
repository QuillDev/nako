import type { AccessStore } from "../db/access.ts";
import type { ToolContext } from "../providers/types.ts";
import { getRootHome } from "../config/index.ts";
import { DesktopManager } from "../desktops/manager.ts";
import { desktopsConfig } from "../desktops/reaper.ts";
import { createAccessTools } from "../tools/access.ts";
import { BrowserSessions, createBrowserTools } from "../tools/browser.ts";
import { createCommentWatchTools } from "../tools/comment-watch.ts";
import { createComputerUseTools } from "../tools/computer_use.ts";
import { type BuiltinTools, type CoreToolDeps, createCoreTools, registerBuiltinTools } from "../tools/core.ts";
import { type CronJob, createCronTools } from "../tools/cron.ts";
import { portalContextPolicy } from "./context.ts";
import { createDesktopTools } from "../tools/desktop.ts";
import { createGroupTools, type PortalApiCall } from "../tools/groups.ts";
import { createImageGenTools } from "../tools/image_gen.ts";
import { createLocationTools } from "../tools/location.ts";
import { createMessageLogTools } from "../tools/message-log.ts";
import { createMessagingTools, type SendMessageFn, type SlackActions } from "../tools/messaging.ts";
import type { RegisteredTool } from "../tools/registry.ts";
import { createWakeTools } from "../tools/wake.ts";

/** Portal tools that load on demand through tool_search instead of being sent with every request. */
const DEFERRED = new Set([
  "browser_vault",
  "computer_use",
  "desktop",
  "image_generate",
  "access_manage",
  "comment_watch",
  "message_log",
  "send_message",
  "slack_message",
  "slack_file_download",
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
  "cronjob_manage",
]);

/** What the Portal application supplies on top of the core tools: identities, integrations, messaging and scheduling. */
export type PortalToolDeps = {
  access?: AccessStore;
  portalDir?: string;
  portalApiCall?: PortalApiCall;
  onSendMessage?: SendMessageFn;
  slackActions?: () => SlackActions | null;
  runCronJob?: (job: CronJob, ctx: ToolContext) => Promise<unknown>;
};

/** Browser, desktop, computer use and image generation: integrations the Portal machine provides. */
function integrationTools(core: CoreToolDeps, browserSessions: BrowserSessions): RegisteredTool[] {
  const env = core.env ?? process.env;
  const browserCfg = core.config?.browser ?? {};
  const rootHome = core.rootHome ?? getRootHome();
  const desktopConfig = async () => {
    try {
      return core.liveConfig ? await core.liveConfig() : core.config;
    } catch {
      return core.config;
    }
  };
  const desktopEndpoint = async (name: string) => {
    const manager = new DesktopManager(desktopsConfig(await desktopConfig()), rootHome);
    const desk = manager.read(name);
    if (!desk) return null;
    manager.touch(name);
    return `http://127.0.0.1:${desk.cdpPort}`;
  };
  return [
    ...createBrowserTools({
      profileHome: core.profileHome,
      vault: core.vault,
      sessions: browserSessions,
      endpoint: typeof browserCfg.cdp_url === "string" ? browserCfg.cdp_url : undefined,
      chromePath: typeof browserCfg.chrome_path === "string" ? browserCfg.chrome_path : undefined,
      desktopEndpoint,
    }),
    ...createDesktopTools({ profileHome: core.profileHome, rootHome, config: desktopConfig }),
    ...createComputerUseTools({ profileHome: core.profileHome }),
    ...createImageGenTools({ profileHome: core.profileHome, env, providerKey: core.providerKey, config: core.config?.image_gen }),
  ];
}

function portalTools(portal: PortalToolDeps, core: CoreToolDeps): RegisteredTool[] {
  const out: RegisteredTool[] = [...createCronTools({ profileHome: core.profileHome, runJob: portal.runCronJob, listPresets: core.listPresets })];
  const { sessions } = core;
  if (sessions) out.push(...createMessageLogTools(sessions, portal.slackActions), ...createCommentWatchTools({ sessions }));
  if (portal.access && sessions) out.push(...createAccessTools({ access: portal.access, sessions }));
  if (portal.onSendMessage) out.push(...createMessagingTools(portal.onSendMessage, portal.slackActions));
  if (portal.portalDir || portal.portalApiCall) {
    const portalDeps = { portalDir: portal.portalDir ?? "", call: portal.portalApiCall, sessions };
    out.push(...createGroupTools(portalDeps), ...createLocationTools(portalDeps), ...createWakeTools(portalDeps));
  }
  return out;
}

/** A tools factory for the gateway: the core tools plus whatever the Portal supplies. */
export function createPortalToolsFactory(portal: PortalToolDeps): (deps: CoreToolDeps) => BuiltinTools {
  return (deps) => {
    const tools = createCoreTools({ ...deps, contextPolicy: portalContextPolicy(deps.sessions, portal.access) });
    const browserSessions = new BrowserSessions();
    registerBuiltinTools(tools.registry, [...integrationTools(deps, browserSessions), ...portalTools(portal, deps)], DEFERRED);
    return {
      ...tools,
      shutdown: () => {
        tools.shutdown();
        browserSessions.closeAll();
      },
    };
  };
}
