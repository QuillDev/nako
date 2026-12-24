import { createHash } from "node:crypto";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { memberServices } from "./member-services.ts";
import type { SlackProfile } from "./slack-profiles.ts";

type Slack = NonNullable<AppConfig["slack"]>;
export type Person = NonNullable<Slack["people"]>[number];

export function workspaceEnabled(slack: AppConfig["slack"]): slack is Slack & { coworker_access: true; default_profile: SlackProfile } {
  return slack?.coworker_access === true && !!slack.default_profile;
}

/** Owner assignments only. A self-service connection proves possession, not a grant. */
export function personFor(config: AppConfig, source: string, id: string): Person | undefined {
  const slack = config.slack;
  if (!slack?.default_profile || !id) return;
  const key = source === "slack" ? "slack_id" : source === "discord" ? "discord_id" : source === "portal" ? "portal_account" : null;
  if (!key || id === "default" || id === config.modules?.[source]?.settings?.my_account) return;
  return slack.people?.find(p => p[key] === id);
}

export function personProfile(config: AppConfig, source: string, id: string): SlackProfile | undefined {
  const slack = config.slack;
  if (!slack?.default_profile) return;
  const person = personFor(config, source, id);
  if (!person) return slack.default_profile;
  return { team: slack.default_profile.team, permissions: person.permissions ?? slack.default_profile.permissions,
    individual: person.permissions !== undefined, extras: person.extras, context: person.context, portal_account: person.portal_account };
}

// Absent versions must leave existing conversation keys unchanged.
export function sharedPromptVersions(slack: AppConfig["slack"], profile?: SlackProfile) {
  const versions: string[] = [];
  if (slack?.instructions_version) versions.push(`instructions:${slack.instructions_version}`);
  if (!profile?.individual && slack?.default_permissions_version) versions.push(`default:${slack.default_permissions_version}`);
  return versions;
}

export function workSources(config: AppConfig) {
  return Object.keys(config.slack?.work_tools ?? {}).map(name => config.mcp_servers?.[name]);
}

/** Settings of the modules members sign in to. Part of the chat key, with an empty slot when there are none. */
export function serviceSettings(config: AppConfig) {
  const names = memberServices();
  return names.length ? names.map(name => config.modules?.[name]) : [undefined];
}

export function teamPreset(config: AppConfig, source: string): string | undefined {
  return (source === "slack" ? config.slack?.chat_preset : undefined) ?? config.slack?.team_preset;
}

/** Discord chat keys have one token slot. Rotate it on a link or policy change. */
export function teamDiscordToken(config: AppConfig, user: string, bindingToken?: string): string {
  const slack = config.slack;
  const profile = personProfile(config, "discord", user);
  const policy = ["team", user, bindingToken, personFor(config, "discord", user), profile,
    // Preserve conversation keys for hosts that never configured sandbox skills or repositories.
    slack?.profile_instructions, slack?.team_preset, null, null, slack?.team_invoice_submissions,
    ...serviceSettings(config), slack?.work_tools, workSources(config), ...sharedPromptVersions(slack, profile)];
  if (slack?.coworker_access) policy.push("coworker_access");
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 32);
}
