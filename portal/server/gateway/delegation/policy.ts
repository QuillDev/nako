import { z } from "zod";
import { teamUploadRoot } from "../../../../agent/src/agent/team-uploads.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { workAccounts, workScope, type WorkAccounts } from "../../../../agent/src/db/work.ts";
import { describeGoogle, type GoogleAccount } from "../../../../agent/src/providers/google-oauth.ts";
import { memberServices, ServiceReconnect } from "./member-services.ts";
import { accountTools } from "./work-accounts.ts";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import type { SessionRow } from "../../../../agent/src/db/schemas.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { type AppConfig, loadSoulPrompt, OWNER_ONLY_MARK, sharedNotes, sharesThreads } from "../../../../agent/src/config/index.ts";
import { prompt } from "../../../../agent/src/prompts/index.ts";
import type { TurnPolicy } from "../../../../agent/src/agent/agent-context.ts";
import type { RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { platformChat, sharedChat } from "../../../../agent/src/agent/runtime.ts";
import type { NakoRuntime, TurnRequest } from "../runtime.ts";
import type { RequestAudience } from "../modules/api.ts";
import type { ModulePolicy } from "../policy.ts";
import type { SendMessageFn } from "../tools/messaging.ts";
import { slackReply, slackRules } from "../transports/slack-silence.ts";
import { draftRequester, portalAssignment, portalProfile, profileInstructions, profileScope, slackContactPrefix, slackProfile, teamWorkspaceBaseInstructions, verifiedTurnContext, type SlackProfile, type WorkServers } from "./slack-profiles.ts";
import { personFor, personProfile, serviceSettings, teamDiscordToken, teamPreset, workspaceEnabled } from "./people.ts";
import { draftTool } from "./slack-draft.ts";
import { threadLinkTools } from "./slack-reads.ts";
import { draftFollowup } from "./slack-followup.ts";
import { approvalTools, draftHelp, takeHelpOffer } from "./approval.ts";
import { readOrigin } from "./request-source.ts";
import { coworkerTools } from "./continuations.ts";
import type { Delegation } from "./types.ts";

type ChatAudience = { scope: "team" | "dm"; accountId: string | null; accounts?: WorkAccounts; draftOnly?: true; teamWorkspace?: true; profile?: SlackProfile };

function chatMatcher(source: "slack" | "discord", type: string | null, sender: string, chat: string) {
  const slack = source === "slack";
  if (!(slack ? /^[UW][A-Z0-9]+$/ : /^\d{1,20}$/).test(sender)) return null;
  const dm = type === "dm";
  if (!dm && type !== "channel" && type !== "thread") return null;
  const base = slack ? (dm ? /^D[A-Z0-9]+(?::\d+(?:\.\d+)?)?$/ : /^[CG][A-Z0-9]+(?::\d+(?:\.\d+)?)?$/) : /^\d{1,20}$/;
  return (scope: string) => {
    const suffix = `:${scope}:${sender}`;
    return chat.endsWith(suffix) && base.test(chat.slice(0, -suffix.length));
  };
}

/** A shared thread has no sender in its key. Admission, blocks and the verified audience still apply to each sender. */
function sharedMatcher(config: AppConfig, type: string | null, sender: string, chat: string) {
  if (type !== "thread" || !/^[UW][A-Z0-9]+$/.test(sender) || !sharesThreads(config, chat.split(":")[0]!)) return null;
  return (scope: string) => scope !== "draft:team";
}

function sameUser(row: SessionRow, session: SessionRow) {
  return row.user_id === session.user_id || (sharedChat(row.source, row.chat_id) && row.user_id === null);
}

/** Scope is part of the chat key so an ACL or account change can never upgrade existing history. */
export async function audience(store: SessionStore, config: AppConfig, source: string, chat: string | null,
  type: string | null, sender: string | null, event?: TurnRequest["slackEvent"] | RequestAudience): Promise<"owner" | ChatAudience | null> {
  if (!platformChat(source) || !sender || !chat || !config.modules?.[source]?.enabled) return null;
  const matches = sharedChat(source, chat) ? sharedMatcher(config, type, sender, chat) : chatMatcher(source, type, sender, chat);
  if (!matches) return null;
  const access = new AccessStore(store);
  const allowed = z.array(z.string()).parse(await access.get(`${source}-users`));
  if (source === "slack" && (await access.get("slack-blocked")).includes(sender)) return null;
  const scope = type === "dm" ? "dm" : "team";
  if (matches("draft:team")) return event && "draft" in event ? draftAudience(store, config, source, scope, sender, chat, allowed, event) : null;
  if (config.modules[source].settings?.my_account === sender) {
    if (allowed.length && !allowed.includes(sender)) return null;
    return ownerAudience(access, source, sender, scope, matches);
  }
  return teammateAudience(store, config, source, sender, allowed, scope, matches, chat.split(":")[0]!, event);
}

async function draftAudience(store: SessionStore, config: AppConfig, source: string, scope: ChatAudience["scope"],
  sender: string, chat: string, allowed: string[], event?: TurnRequest["slackEvent"]): Promise<ChatAudience | null> {
  if (source !== "slack" || scope !== "team" || allowed.includes(sender) || !config.slack?.team_preset ||
      sender === config.modules?.slack?.settings?.my_account || personFor(config, "slack", sender)) return null;
  const target = draftTarget(config, chat, event);
  if (!target || !draftRequester(target, sender, true) || (await new ChatBindings(store).workIdentity(source, sender)).token) return null;
  return { scope, accountId: null, draftOnly: true };
}

async function teammateAudience(store: SessionStore, config: AppConfig, source: "slack" | "discord", sender: string,
  allowed: string[], scope: ChatAudience["scope"], matches: (suffix: string) => boolean, channel: string, event?: TurnRequest["slackEvent"] | RequestAudience): Promise<ChatAudience | null> {
  if (!allowed.includes(sender) || !workspaceEnabled(config.slack)) return null;
  const binding = await new ChatBindings(store).workIdentity(source, sender);
  const { accountId, accounts } = binding;
  if (source === "discord") return event ? null : discordAudience(config, sender, scope, matches, binding);
  const workspace = event?.workspace;
  if (!workspace) return null;
  const profile = eventProfile(config, sender, scope, channel, event);
  if (!profile) return null;
  const identity = binding.token ?? "guest";
  if (!matches(`${identity}${profileScope(config, profile, workspace, sender)}:${scope}`)) return null;
  return { scope, profile, accountId, accounts, teamWorkspace: true };
}

function discordAudience(config: AppConfig, sender: string, scope: ChatAudience["scope"], matches: (suffix: string) => boolean,
  binding: Awaited<ReturnType<ChatBindings["workIdentity"]>>): ChatAudience | null {
  const { accountId, accounts } = binding;
  const profile = personProfile(config, "discord", sender);
  if (!profile || !matches(`${teamDiscordToken(config, sender, binding?.token)}:${scope}`)) return null;
  return { scope, accountId, accounts, profile, teamWorkspace: true };
}

function eventProfile(config: AppConfig, sender: string, scope: ChatAudience["scope"],
  channel: string, event: TurnRequest["slackEvent"] | RequestAudience) {
  const workspace = event?.workspace;
  const internal = event?.internal === true && event.team === config.slack?.default_profile?.team;
  if (workspace && (!internal || workspace.channel !== channel || workspace.user !== sender ||
      typeof workspace.verify !== "function" || !slackWorkspace(config, sender, channel))) return null;
  return slackProfile(config, sender, internal && (scope === "dm" || !!workspace));
}

async function ownerAudience(access: AccessStore, source: string, sender: string, scope: ChatAudience["scope"], matches: (suffix: string) => boolean): Promise<"owner" | null> {
  const admins = z.array(z.string()).parse(await access.get(source === "slack" ? "slack-admins" : "discord-owners"));
  if (!admins.includes(sender)) return null;
  return matches(scope === "dm" ? "owner" : "owner-channel") ? "owner" : null;
}

export async function isOwnerChat(store: SessionStore, row: SessionRow) {
  if (row.account_id !== "default") return false;
  return await audience(store, await new ConfigStore(store).get(), row.source, row.chat_id, row.chat_type, row.user_id) === "owner";
}

/** Read through a fresh ConfigStore: a parse failure must not fall back to yesterday's permissions. */
export async function chatScope(runtime: NakoRuntime, request: TurnRequest) {
  const { source, chat_id, chat_type } = request.session;
  if (!platformChat(source)) return null;
  const user_id = sharedChat(source, chat_id) ? request.requesterId : request.session.user_id;
  if (!user_id || user_id !== request.requesterId) throw new Error("Missing chat identity");
  const scope = await audience(runtime.store, await new ConfigStore(runtime.store).get(), source, chat_id, chat_type, user_id, request.slackEvent);
  if (!scope || (scope === "owner" && request.continuation)) throw new Error("Chat unavailable");
  return scope;
}

function userMessageId(request: TurnRequest, scope: ChatAudience | "member") {
  if (request.session.source === "discord" && (scope === "member" || !scope.profile)) return;
  if (request.continuation) return;
  const row = request.history.at(-1);
  if (row?.role === "user" && row.sender_type === "user" && row.sender_id === request.requesterId) return row.id;
}

function slackVoice(config: AppConfig, home: string) {
  const soul = loadSoulPrompt(home);
  const voice = soul.includes(OWNER_ONLY_MARK) ? soul.split(OWNER_ONLY_MARK)[0]!.trim() : "";
  return voice || prompt(config, "agent.default_voice");
}

function slackInstructions(config: AppConfig, home: string, draft?: boolean) {
  return [slackVoice(config, home), prompt(config, "slack.sender"), slackReply(config),
    prompt(config, "team.guest_intro"),
    draft ? "" : prompt(config, "team.guest_unavailable"),
  ].join("\n\n");
}

export function portalTeamWorkspace(config: AppConfig, accountId: string): boolean {
  const slack = config.slack;
  return !!accountId && accountId !== "default" && workspaceEnabled(slack) &&
    portalAssignment(config, accountId).profile?.team === slack.default_profile.team;
}

export function slackWorkspace(config: AppConfig, sender: string, channel: string) {
  const slack = config.slack;
  return config.modules?.slack?.enabled === true && config.modules.slack.settings?.my_account !== sender &&
    workspaceEnabled(slack) &&
    slackProfile(config, sender, true)?.team === slack.default_profile.team &&
    (channel.startsWith("D") || !slack.work_channels || slack.work_channels.includes(channel));
}

async function checkRequester(runtime: NakoRuntime, sender: string, scope: ChatAudience) {
  if (!scope.draftOnly && !(await runtime.access.get("slack-users")).includes(sender)) throw new Error("Chat unavailable");
}

function draftTarget(config: AppConfig, chat: string | null, event?: TurnRequest["slackEvent"]) {
  if (!event?.internal || !event.draft || event.draft.channel !== chat?.split(":")[0] || typeof event.draft.verify !== "function") return;
  const target = config.slack?.draft_channels?.[event.draft.channel];
  if (target?.team === event.team && JSON.stringify(target) === event.draft.target) return target;
}

function specializedChannel(scope: ChatAudience) {
  return scope.scope === "team" && (!scope.profile || scope.teamWorkspace);
}

function continuationDraftTarget(config: AppConfig, scope: ChatAudience, session: SessionRow) {
  if (!scope.teamWorkspace || session.source !== "slack" || !session.user_id || !session.chat_id) return;
  const target = config.slack?.draft_channels?.[session.chat_id.split(":")[0]!];
  if (target && target.team === scope.profile?.team && draftRequester(target, session.user_id, false)) return target;
}

function draftAccess(config: AppConfig, request: TurnRequest, scope: ChatAudience | "member", message?: number) {
  if (scope === "member" || !specializedChannel(scope)) return;
  if (request.continuation) return continuationDraftTarget(config, scope, request.session);
  const { source, chat_id, user_id } = request.session;
  const event = request.slackEvent;
  const target = draftTarget(config, chat_id, event);
  if (source === "slack" && user_id && message && event && event.length > 0 && event.length <= request.text.length &&
      target && draftRequester(target, user_id, !!scope.draftOnly)) return target;
  if (scope.draftOnly) throw new Error("Chat unavailable");
}

export function verifyDiscordEvent(request: Pick<TurnRequest, "platformMessage" | "text">, dm: boolean) {
  const event = request.platformMessage;
  if (!event?.id || !event.bot || !event.text || event.text !== request.text ||
      (dm ? event.workspace !== null : !event.workspace)) throw new Error("Missing verified Discord event");
}

async function workAccess(store: SessionStore, config: AppConfig, request: TurnRequest, scope: ChatAudience | "member", message?: number) {
  if (scope === "member") {
    const teamWorkspace = portalTeamWorkspace(config, request.accountId);
    const accounts = await workAccounts(store, request.accountId);
    const profile = await portalProfile(store, config, request.accountId, request.session.id, teamWorkspace, message, accounts);
    return { accounts, profile, teamWorkspace, work: !!profile, help: profile ? message : undefined };
  }
  const { profile, teamWorkspace, accounts } = scope;
  if (!profile) return { accounts, profile, teamWorkspace, work: false, help: message };
  if (request.continuation && teamWorkspace) return { accounts, profile, teamWorkspace, work: true };
  if (request.session.source === "discord") {
    if (!message || !request.freshHuman) throw new Error("Missing Discord message");
    verifyDiscordEvent(request, scope.scope === "dm");
    return { accounts, profile, teamWorkspace, work: teamWorkspace, help: teamWorkspace ? message : undefined };
  }
  if (!message || !request.text || request.slackEvent?.team !== profile.team) throw new Error("Missing verified Slack event");
  return { accounts, profile, teamWorkspace, work: teamWorkspace, help: message };
}

async function threadLinks(runtime: NakoRuntime, config: AppConfig, request: TurnRequest, scope: ChatAudience | "member", message?: number) {
  if (scope === "member" || scope.scope !== "team" || request.slackEvent?.draft || !(await runtime.access.get("slack-users")).includes(request.session.user_id!)) return [];
  if (!request.continuation && (!message || !request.slackEvent?.threadLinks)) return [];
  if (request.continuation && !scope.teamWorkspace) return [];
  return threadLinkTools(runtime, request, config, scope.profile?.team);
}

function continuationActions(ctx: Delegation, request: TurnRequest, config: AppConfig, draft: ReturnType<typeof draftAccess>): { tools: RegisteredTool[]; reply?: string; canAsk?: boolean } {
  if (!ctx.teamWorkspace) return { tools: [] };
  const review = approvalTools(ctx, request);
  return { tools: draft ? [draftTool(ctx, request, config, draft), ...review] : review };
}

async function requestActions(ctx: Delegation, request: TurnRequest, config: AppConfig, scope: ChatAudience | "member",
  draft: ReturnType<typeof draftAccess>, send?: SendMessageFn, help?: number) {
  if (request.continuation) return continuationActions(ctx, request, config, draft);
  const offer = ctx.teamWorkspace && help ? await takeHelpOffer(ctx, request) : undefined;
  const review = send || ctx.teamWorkspace ? approvalTools(ctx, request, help, offer) : [];
  if (!draft) return { tools: review };
  const followup = offer ? undefined : await draftFollowup(ctx, request);
  if (followup?.reply) return { tools: [], reply: followup.reply };
  const canAsk = !!send && !!help && scope !== "member" && !scope.draftOnly;
  if (followup?.help) {
    const reply = canAsk && await request.slackEvent!.draft!.verify()
      ? await draftHelp(ctx, request, help, followup.help) : "i can’t send an owner request here.";
    return { tools: [], reply };
  }
  const tools = [draftTool(ctx, request, config, draft, followup?.retry)];
  if (ctx.teamWorkspace) return { tools: [...tools, ...review] };
  return { tools, canAsk };
}

const WORK_SLACK = ["coworker_access", "profile_instructions", "team_invoice_submissions", "work_tools", "work_channels",
  "draft_channels", "thread_links", "team_preset", "chat_preset"] as const;
const WORK_MODULES = {
  google: ["client", "workspace_domains"],
};

// Only what decides a teammate's access or where their work is sent. The other checks
// already compare the requester's own identity and permissions.
function workSettings(config: AppConfig) {
  const { slack, model, fallback_model, custom_providers, modules, mcp_servers } = config;
  const shared = WORK_SLACK.map(key => slack?.[key]);
  const connections = Object.entries(WORK_MODULES).map(([name, keys]) => {
    const module = modules?.[name];
    return [module?.enabled, keys.map(key => module?.settings?.[key])];
  });
  const sources = Object.keys(slack?.work_tools ?? {}).map(name => mcp_servers?.[name]);
  const route = { ...model, reasoning_effort: undefined, service_tier: undefined };
  return JSON.stringify([shared, route, fallback_model, custom_providers, connections, serviceSettings(config), sources]);
}

async function currentSettings(store: SessionStore, initial: AppConfig) {
  const config = await new ConfigStore(store).get();
  if ((config.slack?.default_profile || initial.slack?.default_profile) && workSettings(initial) !== workSettings(config)) throw new Error("Settings changed");
  return config;
}

async function checkMember(store: SessionStore, row: SessionRow) {
  const role = await store.getKv(`portal:role:${row.account_id}`);
  if (role !== "admin" && role !== "user") throw new Error("Member chat unavailable");
}

async function checkServices(store: SessionStore, row: SessionRow, accounts?: WorkAccounts) {
  await checkMember(store, row);
  const current = await workAccounts(store, row.account_id);
  if (!accounts || workScope(current) !== workScope(accounts)) throw new Error("Connected accounts changed");
  return current;
}

async function accessChecks(runtime: NakoRuntime, request: TurnRequest, scope: ChatAudience | "member", listed: boolean, config: AppConfig, accounts: WorkAccounts | undefined, teamWorkspace?: boolean, verified: RequestAudience | undefined = request.slackEvent) {
  const { store } = runtime;
  const { id: sessionId, source, chat_id, user_id, account_id } = request.session;
  const expected = workSettings(config);
  const check = async () => {
    const row = request.continuation ? await store.liveSession(sessionId) : await store.getSession(sessionId);
    if (!row || row.account_id !== account_id || !sameUser(row, request.session) || row.source !== source || row.chat_id !== chat_id ||
        row.hidden || row.ended_at !== null || request.signal.aborted) throw new Error("Chat unavailable");
    const live = await new ConfigStore(store).get();
    if (expected !== workSettings(live)) throw new Error("Settings changed");
    if (scope === "member") {
      const current = await checkServices(store, row, accounts);
      await portalProfile(store, live, account_id, sessionId, !!teamWorkspace, undefined, current);
    } else {
      if (listed) await checkRequester(runtime, user_id!, scope);
      const current = await audience(store, live, source, chat_id, row.chat_type, user_id, verified);
      if (!current || current === "owner" || current.scope !== scope.scope || current.accountId !== scope.accountId || current.teamWorkspace !== scope.teamWorkspace ||
          JSON.stringify(current.profile) !== JSON.stringify(scope.profile)) throw new Error("Chat unavailable");
    }
  };
  // A shell can outlive its turn and its original chat (handoff). Check the
  // identity itself, not the old session's aborted signal or ended_at.
  const checkJob = async () => {
    if (scope === "member") {
      if (expected !== workSettings(await new ConfigStore(store).get())) throw new Error("Settings changed");
      await checkServices(store, request.session, accounts);
      return;
    } else {
      const current = await audience(store, await new ConfigStore(store).get(), source, chat_id, request.session.chat_type, user_id, verified);
      // Other chat keys change with the person's permissions. A shared thread's key doesn't, so compare them here.
      const unchanged = !sharedChat(source, chat_id) || (current && current !== "owner" && JSON.stringify(current.profile) === JSON.stringify(scope.profile));
      if (unchanged && current && current !== "owner" && current.teamWorkspace && current.accountId === scope.accountId) return;
    }
    throw new Error("Chat unavailable");
  };
  const workspace = verified?.workspace;
  const checkWrite = teamWorkspace && workspace ? async () => {
    if (!await workspace.verify()) throw new Error("Chat unavailable");
    await check();
  } : undefined;
  await (checkWrite ?? check)();
  // Preparing the turn again runs these checks on the current settings, so it only continues if they pass.
  const changed = () => check().then(() => false, () => true);
  return { check, checkWrite, checkJob, changed };
}

/** Keep the member's profile and model constraints, without constructing any work tools. */
export async function privateMemberAccess(runtime: NakoRuntime, request: TurnRequest, initial: AppConfig) {
  const config = await currentSettings(runtime.store, initial);
  const { accounts, teamWorkspace, profile } = await workAccess(runtime.store, config, request, "member", userMessageId(request, "member"));
  const { check } = await accessChecks(runtime, request, "member", false, config, accounts, teamWorkspace);
  const instructions = profile && runtime.vault().redact(profileInstructions(config, "", config.slack?.profile_instructions, profile, request.accountId));
  return { check, teamWorkspace, instructions, sharedPresetId: teamWorkspace ? config.slack?.team_preset : undefined };
}

async function rememberSlackContact(store: SessionStore, session: SessionRow, team: string) {
  if (session.source !== "slack" || !session.user_id) return;
  const key = slackContactPrefix(team) + session.user_id;
  const name = session.display_name?.slice(0, 100) ?? "";
  if (await store.getKv(key) !== name) await store.setKv(key, name);
}

// No inbound event, commands or delegated actions. Use the same identity, profile and model as the original chat.
export async function helpReply(runtime: NakoRuntime, request: TurnRequest, verified?: RequestAudience) {
  const { store } = runtime;
  const config = await new ConfigStore(store).get();
  const { source, chat_id, user_id, chat_type, account_id, id } = request.session;
  const scope = source === "portal" ? "member" : await audience(store, config, source, chat_id, chat_type, user_id, verified);
  if (!scope || scope === "owner" || !runtime.facade.restrictedReply) throw new Error("Chat unavailable");
  const member = scope === "member";
  const team = member ? portalTeamWorkspace(config, account_id) : !!scope.teamWorkspace;
  const accounts = member ? await workAccounts(store, account_id) : scope.accounts;
  const profile = member ? await portalProfile(store, config, account_id, id, team, undefined, accounts) : scope.profile;
  if (team && !profile) throw new Error("Missing work profile");
  const { check, checkWrite } = await accessChecks(runtime, request, scope, false, config, accounts, team, verified);
  const actor = `${source}:${member ? account_id : user_id}`;
  const instructions = [
    restrictedInstructions(runtime, request, config, actor, profile, false, team, false, accounts),
    prompt(config, "team.help_reply"),
  ].join("\n\n");
  const policy = { instructions, sharedPresetId: team || (!member && scope.draftOnly) ? teamPreset(config, source) : undefined, checkAccess: check };
  const text = await runtime.facade.restrictedReply(request, config, team
    ? { ...policy, teamWorkspace: true, turnTools: [] }
    : { ...policy, guest: true });
  await checkWrite?.();
  return text;
}

function humanEvent(request: TurnRequest, actor: string, messageId?: number) {
  const { platformMessage: event, session } = request;
  if (request.continuation) {
    const origin = readOrigin(request.continuation);
    const external = origin.external;
    if (external) return JSON.stringify([actor, external.workspace, origin.chat.split(":")[0], external.id]);
    return JSON.stringify([actor, origin.message]);
  }
  if (event) return JSON.stringify([actor, event.workspace, session.chat_id?.split(":")[0], event.id]);
  if (session.source === "portal" && messageId) return JSON.stringify([actor, messageId]);
}

function teamName(profile: SlackProfile | undefined, work?: boolean) {
  if (!profile || !work) throw new Error("Workspace unavailable");
  return profile.team;
}

async function serviceTools(tools: RegisteredTool[], ctx: Delegation, config: AppConfig,
  accountId: string | null, accounts?: WorkAccounts) {
  const scoped = accounts && await accountTools(ctx, accountId, accounts, config);
  if (scoped) tools.push(...scoped.tools);
  return scoped?.work;
}

const COWORKER_DISABLED_TOOLS = new Set([
  "secret_share",
  "secret_request",
  "browser_list_logins",
  "browser_sign_in",
  "browser_register_passkey",
]);

export async function restrictedPolicy(runtime: NakoRuntime, request: TurnRequest, initial: AppConfig, scope: ChatAudience | "member",
  _modules?: ModulePolicy, send?: SendMessageFn, _workServers?: WorkServers): Promise<TurnPolicy> {
  const { store } = runtime;
  const { id: sessionId, source, user_id, account_id } = request.session;
  const member = scope === "member";
  const actor = `${source}:${member ? account_id : user_id}`;
  const linked = member ? undefined : scope.accountId;
  const requester = linked ? `portal:${linked} via ${actor}` : actor;
  const config = await currentSettings(store, initial);
  const messageId = userMessageId(request, scope);
  const { profile, work, help, teamWorkspace, accounts } = await workAccess(store, config, request, scope, messageId);
  const preset = teamWorkspace || (!member && scope.draftOnly) ? teamPreset(config, source) : undefined;
  const draft = accounts?.github ? undefined : draftAccess(config, request, scope, messageId);
  const links = await threadLinks(runtime, config, request, scope, messageId);
  const listed = [draft, links.length].some(Boolean);

  const { check, checkWrite, checkJob, changed } = await accessChecks(runtime, request, scope, listed, config, accounts, teamWorkspace);
  const eventId = humanEvent(request, actor, messageId);
  const ctx: Delegation = { runtime, sessionId, requester, check, checkWrite, teamWorkspace, eventId };
  if (teamWorkspace) await rememberSlackContact(store, request.session, teamName(profile, work));
  const actions = await requestActions(ctx, request, config, scope, draft, send, help);
  if (actions.reply) return { guest: true, reply: actions.reply };
  const tools = [...actions.tools, ...links];
  const switched = await serviceTools(tools, ctx, config, member ? account_id : scope.accountId, accounts);
  if (teamWorkspace && profile) {
    const { instructions, turnContext } = teamWorkspacePrompt(runtime, request, config, profile, !!draft, actions.canAsk, accounts, switched?.googleAccount);
    return toolsPolicy(ctx, request, messageId, tools, instructions, preset, checkJob, switched, { turnContext, changed });
  }
  const instructions = restrictedInstructions(runtime, request, config, actor, profile, !!draft, teamWorkspace, actions.canAsk, accounts, switched?.googleAccount);
  return toolsPolicy(ctx, request, messageId, tools, instructions, preset, checkJob, switched);
}

/**
 * Workspace turns adjust the normal registry for the requester's accounts and remove
 * disabled tools. Isolated guests get only delegated tools, each with an access check.
 */
async function toolsPolicy(ctx: Delegation, request: TurnRequest, messageId: number | undefined, tools: RegisteredTool[],
  instructions: string, sharedPresetId: string | undefined, checkJob: () => Promise<void>, work: TurnPolicy["work"], workspace?: Pick<TurnPolicy, "turnContext" | "changed">): Promise<TurnPolicy> {
  const policy = { ...workspace, instructions, sharedPresetId, checkAccess: ctx.check };
  if (ctx.teamWorkspace) {
    // Behind search, so a shared thread's tool list stays the same whoever speaks.
    const coworker = await coworkerTools(ctx.runtime, request, messageId);
    return { ...policy, teamWorkspace: true, coworker, checkJob, work, turnTools: sharedChat(request.session.source, request.session.chat_id) ? tools.map(tool => ({ ...tool, deferred: true })) : tools,
      disabledTools: COWORKER_DISABLED_TOOLS };
  }
  return { ...policy, guest: true, delegatedTools: tools.map(tool => guarded(tool, ctx.check)) };
}

function discordConversation(session: SessionRow) {
  if (session.source === "discord") return { channel: session.chat_id!.split(":")[0]!, dm: session.chat_type === "dm" };
}

function teamWorkflow(config: AppConfig) {
  return [
    [
      prompt(config, "team.tools"),
      prompt(config, "team.deliverables"),
    ].join("\n"),
    prompt(config, "team.audience"),
    prompt(config, "team.google"),
    prompt(config, "team.messaging"),
  ].join("\n\n");
}

function draftClarificationHint(config: AppConfig, request: TurnRequest, draft?: boolean) {
  return draft && request.slackEvent?.draft?.clarification
    ? prompt(config, "draft.clarification")
    : "";
}

function staticDraftGuidance(config: AppConfig, draft?: boolean, canAsk?: boolean) {
  return [
    draft ? prompt(config, "draft.guidance") : "",
    canAsk ? prompt(config, "draft.ask_owner") : "",
  ].filter(Boolean).join("\n");
}

function draftGuidance(config: AppConfig, request: TurnRequest, draft?: boolean, canAsk?: boolean) {
  return [draftClarificationHint(config, request, draft), staticDraftGuidance(config, draft, canAsk)].filter(Boolean).join("\n");
}

export function workspaceInstructions(runtime: NakoRuntime, config: AppConfig) {
  return runtime.vault().redact(teamWorkspaceBaseInstructions(config, slackVoice(config, runtime.rootHome), config.slack?.profile_instructions, `${teamWorkflow(config)}\n\n${prompt(config, "agent.lookup")} ${prompt(config, "team.lookup_limit")}`));
}

/** What teammates may see of the notes for where this chat is. */
function placeNotes(config: AppConfig, source: string, channel?: string): string {
  if (channel) return slackRules(config, sharedNotes(config.platform_hints?.slack?.append), config.slack?.channel_prompts?.[channel]?.split(OWNER_ONLY_MARK)[0]);
  return source === "portal" ? sharedNotes(config.platform_hints?.portal?.append) : "";
}

function teamWorkspacePrompt(runtime: NakoRuntime, request: TurnRequest, config: AppConfig, profile: SlackProfile, draft?: boolean, canAsk?: boolean, accounts?: WorkAccounts, googleAccount?: GoogleAccount | null) {
  const { source, user_id, chat_id } = request.session;
  const home = runtime.rootHome;
  const vault = runtime.vault();
  const channel = source === "slack" ? chat_id!.split(":")[0]! : undefined;
  const instructions = workspaceInstructions(runtime, config);
  const uploadRoot = source === "portal"
    ? prompt(config, "team.uploads", { folder: JSON.stringify(teamUploadRoot(home, request.session)) })
    : undefined;
  const extra = [
    serviceInstructions(config, accounts, googleAccount),
    uploadRoot,
    staticDraftGuidance(config, draft, canAsk),
  ].filter(Boolean).join("\n\n");
  const sender = source === "portal" ? request.accountId : user_id!;
  const person = verifiedTurnContext(config, profile, sender, channel, extra, discordConversation(request.session), accounts, googleAccount, sharedChat(source, chat_id));
  const layers = [{ key: "place", text: vault.redact(placeNotes(config, source, channel)) }, { key: `person:${sender}`, text: vault.redact(person) }];
  const ephemeralParts = [
    ...request.attachments.map(path => prompt(config, "team.current_upload", { path: JSON.stringify(path) })),
    draftClarificationHint(config, request, draft),
  ].filter(Boolean);
  const ephemeral = ephemeralParts.length ? vault.redact(ephemeralParts.join("\n")) : undefined;
  return { instructions, turnContext: { layers, ephemeral } };
}

function serviceInstructions(config: AppConfig, accounts?: WorkAccounts, googleAccount?: GoogleAccount | null) {
  if (!accounts || !workScope(accounts)) return;
  return [
    prompt(config, "accounts.tools"),
    accounts.github && prompt(config, "accounts.github"),
    ...Object.keys(accounts.services).map(service => prompt(config, "accounts.service", { service })),
    accounts.google && accounts.google !== "blocked" && (googleAccount
      ? prompt(config, "accounts.google_tools", { account: describeGoogle(googleAccount), label: googleAccount.label })
      : prompt(config, "accounts.google_expired")),
    ...["github", ...new Set([...memberServices(), ...Object.keys(accounts.services)])].map(service => {
      const revision = service === "github" ? accounts.github : accounts.services[service];
      return `${service}: ` + (!revision ? prompt(config, "accounts.shared")
        : revision === "blocked" ? prompt(config, "accounts.blocked")
        : prompt(config, "accounts.connected"));
    }),
  ].filter(Boolean).join("\n");
}

function uploadInstructions(config: AppConfig, home: string, { session, attachments }: TurnRequest) {
  const lines = attachments.map(path => prompt(config, "team.current_upload", { path: JSON.stringify(path) }));
  if (session.source === "portal") {
    const root = teamUploadRoot(home, session);
    lines.unshift(prompt(config, "team.uploads", { folder: JSON.stringify(root) }));
  }
  return lines;
}

function restrictedInstructions(runtime: NakoRuntime, request: TurnRequest, config: AppConfig, actor: string, profile?: SlackProfile, draft?: boolean, teamWorkspace?: boolean, canAsk?: boolean, accounts?: WorkAccounts, googleAccount?: GoogleAccount | null) {
  const { source, user_id, chat_id } = request.session;
  const home = runtime.rootHome;
  const draftInstructions = draftGuidance(config, request, draft, canAsk);
  const services = serviceInstructions(config, accounts, googleAccount);
  const channel = source === "slack" ? chat_id!.split(":")[0]! : undefined;
  if (profile) {
    const team = teamWorkspace ? [
      [
        services || prompt(config, "team.tools"),
        prompt(config, "team.deliverables"),
        ...uploadInstructions(config, home, request),
      ].join("\n"),
      prompt(config, "team.audience"),
      prompt(config, "team.google"),
      prompt(config, "team.messaging"),
      channel && prompt(config, "slack.sender"),
      channel && config.slack?.channel_prompts?.[channel]?.split(OWNER_ONLY_MARK)[0],
      draftInstructions,
    ].filter(Boolean).join("\n\n") : undefined;
    const instructions = profileInstructions(config, slackVoice(config, home), config.slack?.profile_instructions, profile,
      source === "portal" ? request.accountId : user_id!, channel, team,
      discordConversation(request.session), accounts);
    return teamWorkspace ? runtime.vault().redact(instructions) : instructions;
  }
  return [
    source === "portal" ? prompt(config, "team.portal_member")
      : source === "slack" ? slackInstructions(config, home, draft) : prompt(config, "team.guest"),
    services,
    prompt(config, "team.guest_limits", { actor }),
    draftInstructions,
  ].filter(Boolean).join("\n");
}

function guarded(tool: RegisteredTool, check: Delegation["check"]): RegisteredTool {
  return { ...tool, execute: async (args, call) => {
    try {
      await check();
      const result = await tool.execute(args, call);
      await check();
      return result;
    } catch (error) { return { error: error instanceof ServiceReconnect ? error.message : "Action unavailable. Check access before trying again." }; }
  } };
}
