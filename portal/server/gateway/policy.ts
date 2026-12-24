import { acceptedHelpPolicy } from "./delegation/requests.ts";
import { ownerTools } from "./delegation/owner-tool.ts";
import { teamPreset } from "./delegation/people.ts";
import type { WorkServers } from "./delegation/slack-profiles.ts";
import type { Delegation } from "./delegation/types.ts";
import type { RegisteredTool } from "../../../agent/src/tools/registry.ts";
import { continuationRequest } from "./delegation/continuations.ts";
import { machineChat } from "./machines.ts";
import { sharedPolicy } from "./delegation/shared-thread.ts";
import { chatScope, privateMemberAccess, restrictedPolicy } from "./delegation/policy.ts";
import type { PortalApiCall } from "./tools/groups.ts";
import type { SendMessageFn } from "./tools/messaging.ts";
import { assertTrustedOrigin, deliveryCheck, describeTaskOrigin, postedTo, privateSlackReply, readTaskOrigin } from "./task-origin.ts";
import type { TurnPolicy } from "../../../agent/src/agent/agent-context.ts";
import { prompt } from "../../../agent/src/prompts/index.ts";
import type { AppConfig } from "../../../agent/src/config/index.ts";
import type { ModuleChat } from "./modules/api.ts";
import { platformChat, sharedChat, type NakoRuntime, type TurnRequest } from "./runtime.ts";

export function activeMember(accountId: string, role: string | null) {
  return typeof accountId === "string" && /^[A-Za-z0-9_-]+$/.test(accountId) && accountId !== "default"
    && (role === "user" || role === "admin");
}

/** The durable member marker and role must agree, including on a restart or relayed turn. */
export async function memberChat(runtime: NakoRuntime, accountId: string, source: string, userId: string | null, chatId: string | null) {
  const role = await runtime.store.getKv(`portal:role:${accountId}`);
  if (accountId === "default" && role === null) {
    if (platformChat(source)) return false;
    if (["portal", "cli", "cron"].includes(source) && (userId === null || userId === "owner")) return false;
    throw new Error("Unverified requester");
  }
  if (source !== "portal" || userId !== "member" || !activeMember(accountId, role) || !chatId || chatId === "inbox") {
    throw new Error("Member chat unavailable");
  }
  return true;
}

/** Module hooks for resolving a turn, checking its audience and delivering replies. */
export type ModulePolicy = {
  flushReplies?(id?: string): Promise<void>;
  resolveSlackRecipient?(name: string): Promise<string | undefined>;
  sendTeamDM?(platform: "slack" | "discord", user: string, text: string, id: string, verify: () => Promise<boolean>, ownerRelay?: boolean, jpeg?: Buffer<ArrayBuffer>): Promise<void | { channel: string; id: string }>;
  delegatedTools?: (config: AppConfig, scope: Delegation) => RegisteredTool[];
  prompt: (config: AppConfig, chat: ModuleChat) => Promise<string>;
  restricted: (config: AppConfig, chat: ModuleChat) => Promise<boolean>;
};

async function privatePortalPolicy(runtime: NakoRuntime, request: TurnRequest, config: AppConfig): Promise<TurnPolicy | undefined> {
  if (await privateSlackReply(runtime.store, request.session, request.requesterId, request.sender)) {
    return {
      guest: false, chatOnly: true,
      instructions: prompt(config, "portal.private_slack_reply"),
    };
  }
  await assertTrustedOrigin(runtime.store, request.session.id);
  const first = request.history[0];
  if (first?.sender_type === "agent" && first.sender_id === "owner-request" &&
      !(request.sender?.type === "user" && request.sender.id === "owner")) {
    return {
      guest: false, chatOnly: true,
      instructions: prompt(config, "portal.owner_note"),
    };
  }
}

function permissionCaller({ session }: TurnRequest, config: AppConfig, portal?: PortalApiCall) {
  if (session.source === "portal" && session.chat_id && !session.chat_id.startsWith("legacy-inbox-") &&
      config.slack?.default_profile) return portal;
}

function desktopAuthHint(config: AppConfig) {
  if (!config.modules?.desktops?.enabled) return undefined;
  return prompt(config, "portal.desktop_sign_in");
}

function portalNotes(source: string, config: AppConfig) {
  return source === "portal" ? config.platform_hints?.portal?.append : undefined;
}

async function ownerPrompt(request: TurnRequest, config: AppConfig, chat: ModuleChat, modules?: ModulePolicy) {
  const extra = request.session.source === "portal"
    ? prompt(config, "portal.intro")
    : undefined;
  const dive = chat.source === "portal" && chat.chatId?.startsWith("skydive-");
  let checkAccess: (() => Promise<void>) | undefined;
  let allowSilent = false;
  let continuation = false;
  if (dive) chat.dive = (check, silent, takeover) => {
    checkAccess = check;
    allowSilent = silent;
    if (takeover && request.sender?.type === "agent" && request.sender.id === takeover.id) {
      const latest = request.history.findLast(row => row.role === "user" && row.sender_type === "user" && row.sender_id === "owner");
      continuation = latest?.content === takeover.goal;
      if (continuation) checkAccess = () => check(takeover.id);
    }
  };
  const hints = await modules?.prompt(config, chat);
  if (dive) {
    // Only the live session can continue an existing owner request. Driver
    // reports have a separate sender and never carry the private task id.
    const owner = request.sender?.type === "user" && request.sender.id === "owner";
    if (!checkAccess || request.requesterId !== "owner" || (!owner && !continuation)) {
      return {
        guest: false as const, onlyTools: new Set(["skydive_control", "skill_view", "skills_list", "search_context"]), allowSilent,
        turnContext: { layers: [{ key: "place", text: checkAccess ? hints ?? "" : "Dive is disconnected. Ask the owner to start again from the desktop viewer." }] },
      };
    }
    await checkAccess();
  }
  // System instructions are saved when a chat starts. Takeover state changes every turn, and Slack rules must reach chats already open.
  const live = dive || chat.source === "slack";
  const instructions = [extra, !dive && desktopAuthHint(config), !live && hints].filter(Boolean).join("\n\n");
  return { instructions, guidance: live ? hints : portalNotes(chat.source, config), checkAccess, allowSilent };
}

function permissionHint(config: AppConfig, turnTools: RegisteredTool[]) {
  return turnTools.some(tool => tool.name === "team_permissions")
      ? prompt(config, "portal.team_permissions")
      : undefined;
}

function disabledOwnerTools(temporary: boolean, sharedOwner: boolean) {
  const names = [temporary && "skill_manage", sharedOwner && "secret_share"].filter((name) => name !== false);
  return names.length ? new Set(names) : undefined;
}

function isMachine({ session }: TurnRequest) {
  return session.source === "portal" && machineChat(session.chat_id);
}

async function machinePolicy(runtime: NakoRuntime, request: TurnRequest, config: AppConfig, member: boolean): Promise<TurnPolicy> {
  const { id: session, chat_id: chatId, user_id: userId } = request.session;
  const access = member ? await privateMemberAccess(runtime, request, config) : undefined;
  const check = async () => {
    if (access) await access.check();
    else {
      await assertTrustedOrigin(runtime.store, session);
      if (await readTaskOrigin(runtime.store, session)) throw new Error("Private chat required");
    }
    const row = await runtime.store.getSession(session);
    if (!row || row.hidden || row.archived || row.ended_at !== null || row.source !== "portal" || row.chat_type !== "dm" ||
        row.account_id !== request.accountId || row.user_id !== userId || row.chat_id !== chatId) throw new Error("Private chat required");
  };
  const tools = runtime.machines.tools(request, check);
  const instructions = [
    access?.instructions,
    prompt(config, "machine.intro"),
    prompt(config, "machine.untrusted"),
    prompt(config, "machine.limits"),
    prompt(config, "machine.scope"),
  ].filter(Boolean).join("\n\n");
  if (access?.teamWorkspace) return { ...tools, instructions, teamWorkspace: true, turnTools: [], sharedPresetId: access.sharedPresetId };
  return member ? { ...tools, instructions, guest: true } : { ...tools, instructions, guest: false };
}

async function resolveRequest(runtime: NakoRuntime, request: TurnRequest) {
  if (request.continuation && isMachine(request)) throw new Error("Chat unavailable");
  const resolved = await continuationRequest(runtime, request);
  if (resolved.session.account_id !== resolved.accountId) throw new Error("Chat account mismatch");
  // A shared thread has no user of its own. Its policy follows whoever sent the current message.
  if (sharedChat(resolved.session.source, resolved.session.chat_id)) {
    if (!resolved.requesterId) throw new Error("Missing chat identity");
    const named = await runtime.store.db.selectFrom("platform_events").select("user_name").where("platform", "=", "slack")
      .where("user_id", "=", resolved.requesterId).where("user_name", "is not", null).orderBy("id", "desc").limit(1).executeTakeFirst();
    return { ...resolved, session: { ...resolved.session, user_id: resolved.requesterId, display_name: named?.user_name ?? null } };
  }
  return resolved;
}

function withWorkInstructions(config: AppConfig, base: string, work: TurnPolicy): TurnPolicy {
  return "chatOnly" in work && work.chatOnly ? work : { ...work, instructions: [base, prompt(config, "agent.lookup"), work.instructions].filter(Boolean).join("\n\n") };
}

export async function turnPolicy(...args: Parameters<typeof senderPolicy>): Promise<TurnPolicy> {
  const [runtime, request, config] = args;
  const policy = await senderPolicy(...args);
  return sharedChat(request.session.source, request.session.chat_id) ? sharedPolicy(runtime, request, config, policy) : policy;
}

async function senderPolicy(runtime: NakoRuntime, request: TurnRequest, config: AppConfig, modules?: ModulePolicy, send?: SendMessageFn, workServers?: WorkServers, portal?: PortalApiCall): Promise<TurnPolicy> {
  request = await resolveRequest(runtime, request);
  const { id: session, source, chat_id: chatId, user_id: userId } = request.session;
  const member = await memberChat(runtime, request.accountId, source, userId, chatId);
  if (isMachine(request)) return machinePolicy(runtime, request, config, member);
  if (member) {
    if (request.requesterId !== "member") throw new Error("Member chat unavailable");
    return restrictedPolicy(runtime, request, config, "member", modules, send, workServers);
  }
  const scope = await chatScope(runtime, request);
  if (scope && scope !== "owner") return restrictedPolicy(runtime, request, config, scope, modules, send, workServers);
  const chat = { session, source, chatId, userId: userId ?? null };
  if (await modules?.restricted(config, chat)) throw new Error("Chat unavailable");
  if (source === "portal") {
    const privateTurn = await privatePortalPolicy(runtime, request, config);
    if (privateTurn) return privateTurn;
  }
  const owner = await ownerPrompt(request, config, chat, modules);
  if (owner.onlyTools) return owner;
  const { instructions, guidance, allowSilent, checkAccess } = owner;
  const origin = await readTaskOrigin(runtime.store, session);
  const work = await acceptedHelpPolicy(runtime, config, modules, origin, request);
  if (work) return withWorkInstructions(config, instructions, work);
  const sharedOwner = scope === "owner" && request.session.chat_type !== "dm";
  const turnTools = ownerTools(runtime, request, modules, !!origin, permissionCaller(request, config, portal));
  return {
    guest: false,
    turnTools,
    disabledTools: disabledOwnerTools(!!request.session.temporary, sharedOwner),
    sharedPresetId: sharedOwner ? teamPreset(config, source) : undefined,
    allowSilent,
    checkAccess: sharedOwner ? async () => {
      const row = await runtime.store.getSession(session);
      if (!row || row.hidden || row.ended_at !== null || row.account_id !== request.accountId || row.chat_id !== chatId ||
          row.source !== source || request.signal.aborted || await chatScope(runtime, { ...request, session: row }) !== "owner") {
        throw new Error("Chat unavailable");
      }
    } : checkAccess,
    instructions: [instructions, prompt(config, "agent.lookup"), permissionHint(config, turnTools), request.session.temporary && prompt(config, "portal.temporary")].filter(Boolean).join("\n\n"),
    turnContext: { layers: [{ key: "place", text: guidance ?? "" }, { key: "task", text: origin ? describeTaskOrigin(config, origin) : "" }] },
    // A thread can receive its reply target while it is already running.
    checkDelivery: async tools => {
      const current = await readTaskOrigin(runtime.store, request.session.id);
      if (!current || tools.some(p => postedTo(p.name, p.args, p.result, current.replyTo))) return null;
      return deliveryCheck(config, current);
    },
  };
}
