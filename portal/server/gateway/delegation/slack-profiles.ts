import { createHash } from "node:crypto";
import { type AppConfig } from "../../../../agent/src/config/index.ts";
import { prompt } from "../../../../agent/src/prompts/index.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import type { ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import { slackReply } from "../transports/slack-silence.ts";
import { workAccounts, workScope, type WorkAccounts } from "../../../../agent/src/db/work.ts";
import { describeGoogle, type GoogleAccount } from "../../../../agent/src/providers/google-oauth.ts";
import { memberService } from "./member-services.ts";
import { personFor, personProfile, sharedPromptVersions, workSources } from "./people.ts";

type Slack = NonNullable<AppConfig["slack"]>;
export type SlackProfile = NonNullable<Slack["default_profile"]> & { context?: string; extras?: string; portal_account?: string; individual?: boolean };
export type WorkServers = (config: AppConfig) => ModuleMcpServer[];

export function draftRequester(target: NonNullable<Slack["draft_channels"]>[string], sender: string, draftOnly: boolean) {
  if (draftOnly) return target.draft_only?.includes(sender) === true;
  return target.requesters?.includes(sender) ?? !target.draft_only;
}

// Discovery hints for the private owner tool, never an admission list.
export const slackContactPrefix = (team: string) => `slack:team-contact:${team}:`;

export function slackProfile(config: AppConfig, sender: string, useDefault: boolean) {
  const slack = config.slack;
  if (useDefault || personFor(config, "slack", sender)) return personProfile(config, "slack", sender) ?? slack?.default_profile;
}

// Keep both the identity binding and the policy in the conversation key. Changing either
// invalidates in-flight delivery and can't expose the previous conversation's tool results.
export function profileScope(config: AppConfig, profile: SlackProfile | undefined, workspace?: { channel?: string; linkedTurn?: string }, sender?: string) {
  const slack = config.slack;
  if (!profile || !slack) return "";
  const policy: unknown[] = [profile, slack.profile_instructions, slack.work_tools, slack.work_channels, workSources(config), config.modules?.erp, ...sharedPromptVersions(slack, profile)];
  const person = sender ? personFor(config, "slack", sender) : personFor(config, "portal", profile.portal_account ?? "");
  if (person) policy.push(person);
  if (profile === slack.default_profile) policy.push("default");
  if (!workspace) policy.push("outside-workspace");
  if (workspace && slack.coworker_access) policy.push("coworker_access");
  if (workspace) {
    const { channel } = workspace;
    // Never replay another channel's tool results in a later turn.
    if (workspace.linkedTurn) policy.push(workspace.linkedTurn);
    // Keep the two retired sandbox slots empty so unchanged policies can still deliver pending replies.
    policy.push("team", slack.team_invoice_submissions, null, null, channel && slack.channel_prompts?.[channel],
      channel && slack.draft_channels?.[channel], channel && slack.thread_links?.filter(rule => rule.channel === channel));
  }
  return ":p" + createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 32);
}

export function portalAssignment(config: AppConfig, account: string) {
  const person = personFor(config, "portal", account);
  const owner = person?.slack_id ?? (person ? "portal" : "default");
  return { owner, profile: personProfile(config, "portal", account) ?? config.slack?.default_profile };
}

export function portalScope(config: AppConfig, account: string, teamWorkspace: boolean, accounts: WorkAccounts) {
  const { owner, profile } = portalAssignment(config, account);
  const services = workScope(accounts);
  const scope = profile ? owner + profileScope(config, profile, teamWorkspace ? {} : undefined) + services : services || null;
  return { profile, scope };
}

// Recheck at execution time too. Never resume an unfinished tool call under different permissions.
export async function portalProfile(store: SessionStore, config: AppConfig, account: string, session: string, teamWorkspace: boolean, message?: number, accounts?: WorkAccounts) {
  const key = `portal:work-scope:${session}`;
  const { scope, profile } = portalScope(config, account, teamWorkspace, accounts ?? await workAccounts(store, account));
  if (await store.getKv(key) !== scope) {
    if (!message) throw new Error("Profile changed. Send a new message.");
    await store.db.transaction().execute(async trx => {
      await trx.updateTable("messages").set({ active: 0 }).where("session_id", "=", session)
        .where("active", "=", 1).where("id", "<", message).execute();
      await trx.deleteFrom("kv").where("key", "=", `team-drive-reference:${session}`).execute();
      await trx.deleteFrom("kv").where("key", "=", `nako_prompt:${JSON.stringify([account, session])}`).execute();
      if (scope) await trx.insertInto("kv").values({ key, value: scope })
        .onConflict(oc => oc.column("key").doUpdateSet({ value: scope })).execute();
      else await trx.deleteFrom("kv").where("key", "=", key).execute();
    });
  }
  // A disabled turn is already in the transcript. Don't replay it if the owner opts back in.
  if (profile && !teamWorkspace) throw new Error("Coworker access disabled");
  return profile;
}

/** Static shared system prompt top for all team workspace sessions (teammates, channels, workers). */
export function teamWorkspaceBaseInstructions(config: AppConfig, voice: string, instructions: string | undefined, teamInstructions: string) {
  return [
    prompt(config, "safety.fixed"),
    prompt(config, "safety.connected_services"),
    prompt(config, "safety.permission_order"),
    prompt(config, "team.ordinary_work"),
    prompt(config, "team.allowed_work"),
    prompt(config, "team.blocked_work"),
    prompt(config, "team.prepare_help"),
    prompt(config, "team.consent"),
    prompt(config, "safety.owner_heading"), voice, instructions, teamInstructions,
  ].filter(Boolean).join("\n\n");
}

function permissionLines(config: AppConfig, profile: SlackProfile, sender: string) {
  const base = prompt(config, profile.individual ? "person.permissions_individual" : "person.permissions_default", { sender, permissions: JSON.stringify(profile.permissions) });
  return profile.extras ? `${base}\n${prompt(config, "person.extras", { sender, extras: JSON.stringify(profile.extras) })}` : base;
}

function identityLine(config: AppConfig, profile: SlackProfile, sender: string, channel?: string, discord?: { channel: string; dm: boolean }) {
  const audience = prompt(config, discord?.dm || channel?.startsWith("D") ? "person.audience_private" : "person.audience_channel");
  const identity = discord ? prompt(config, "person.discord", { sender, channel: discord.channel, audience })
    : channel ? prompt(config, "person.slack", { sender, team: profile.team, channel, audience })
    : prompt(config, "person.portal", { sender });
  return prompt(config, "person.identity", { identity });
}

/** Per-speaker/channel/account verified context appended at the bottom of history instead of the system prompt. */
export function verifiedTurnContext(config: AppConfig, profile: SlackProfile, sender: string, channel?: string, extra?: string,
  discord?: { channel: string; dm: boolean }, accounts?: WorkAccounts, googleAccount?: GoogleAccount | null, shared?: boolean) {
  const personal = accounts && (["github", "erp"] as const).filter(service => accounts[service] && accounts[service] !== "blocked");
  return [
    prompt(config, shared ? "person.intro_shared" : "person.intro", { sender }),
    identityLine(config, profile, sender, channel, discord),
    permissionLines(config, profile, sender),
    prompt(config, "person.context", { context: JSON.stringify(profile.context ?? "") }),
    prompt(config, "safety.untrusted_input", { scope: prompt(config, "person.follow_request") }),
    personal?.length ? prompt(config, "accounts.exception", { services: personal.join(", ") }) : undefined,
    accounts?.google && accounts.google !== "blocked"
      ? prompt(config, "accounts.google", { account: googleAccount ? describeGoogle(googleAccount) : "their connected Google account", label: googleAccount?.label ?? "<email>" })
      : undefined,
    extra,
  ].filter(Boolean).join("\n\n");
}

export function profileInstructions(config: AppConfig, voice: string, instructions: string | undefined, profile: SlackProfile, sender: string, channel?: string, teamInstructions?: string,
  discord?: { channel: string; dm: boolean }, accounts?: WorkAccounts) {
  const personal = accounts && (["github", "erp"] as const).filter(service => accounts[service] && accounts[service] !== "blocked");
  return [
    prompt(config, "safety.fixed"),
    personal?.length && prompt(config, "safety.connected_services_named", { services: personal.join(", ") }),
    profile.individual
      ? prompt(config, "safety.individual_permissions")
      : prompt(config, "safety.default_permissions"),
    teamInstructions
      ? prompt(config, "team.ordinary_work")
      : prompt(config, "team.explicit_permissions"),
    prompt(config, "team.allowed_work"),
    prompt(config, "team.blocked_work"),
    teamInstructions && prompt(config, "team.prepare_help"),
    prompt(config, "team.consent"),
    prompt(config, "safety.owner_heading"), voice, instructions, teamInstructions, channel ? slackReply(config) : undefined,
    identityLine(config, profile, sender, channel, discord),
    permissionLines(config, profile, sender),
    prompt(config, "person.context", { context: JSON.stringify(profile.context ?? "") }),
    prompt(config, "safety.untrusted_input", { scope: prompt(config, teamInstructions ? "person.follow_request" : "person.select_work") }),
  ].filter(Boolean).join("\n\n");
}

// Match configured aliases as well as the built-in name so a switched service
// never silently falls back to the workspace MCP login.
export function replacedSources(config: AppConfig, accounts: WorkAccounts) {
  const sources = new Set<string>();
  const service = accounts.erp ? memberService("erp") : undefined;
  for (const name of service?.servers(config) ?? []) sources.add(`mcp:${name}`);
  for (const [name, server] of Object.entries(config.mcp_servers ?? {})) {
    const url = server.url && URL.parse(server.url);
    if (service?.matches(server)) sources.add(`mcp:${name}`);
    if (accounts.github && (/github/i.test(name) || (url && /(^|\.)github(copilot)?\.com$/.test(url.hostname)) ||
        [server.command, ...(server.args ?? [])].some(part => part && /github/i.test(part)))) sources.add(`mcp:${name}`);
  }
  return sources;
}
