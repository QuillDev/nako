import { createHash } from "node:crypto";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import type { SlackProfile } from "./slack-profiles.ts";

export type Person = NonNullable<NonNullable<AppConfig["slack"]>["people"]>[number];

/** Owner assignments only. A self-service connection proves possession, not a grant. */
export function personFor(config: AppConfig, source: string, id: string): Person | undefined {
  const slack = config.slack;
  if (!slack?.team_workspace || !slack.default_profile || !id) return;
  const key = source === "slack" ? "slack_id" : source === "discord" ? "discord_id" : source === "portal" ? "portal_account" : null;
  if (!key || id === "default" || id === config.modules?.[source]?.settings?.my_account) return;
  const person = slack.people?.find(p => p[key] === id);
  if (person) return person;
  return legacyPerson(slack, source, id);
}

function legacyPerson(slack: NonNullable<AppConfig["slack"]>, source: string, id: string): Person | undefined {
  const sender = source === "slack" ? id : source === "portal"
    ? Object.entries(slack.profiles ?? {}).find(([, p]) => p.portal_account === id)?.[0] : undefined;
  if (sender) {
    const profile = slack.profiles?.[sender] ?? slack.team_profiles?.[sender];
    if (!profile || profile.team !== slack.default_profile?.team) return;
    return { slack_id: sender, permissions: profile.permissions, context: slack.profiles?.[sender]?.context,
      portal_account: slack.profiles?.[sender]?.portal_account };
  }
  if (source === "portal" && Object.hasOwn(slack.portal_profiles ?? {}, id)) {
    return { portal_account: id, ...slack.portal_profiles![id] };
  }
}

export function personProfile(config: AppConfig, source: string, id: string): SlackProfile | undefined {
  const slack = config.slack;
  if (!slack?.team_workspace || !slack.default_profile) return;
  const legacy = source === "slack" ? slack.profiles?.[id] : source === "portal"
    ? Object.values(slack.profiles ?? {}).find(p => p.portal_account === id) : undefined;
  if (legacy) return legacy;
  const person = personFor(config, source, id);
  if (!person) return slack.default_profile;
  return { team: slack.default_profile.team, permissions: person.permissions ?? slack.default_profile.permissions,
    context: person.context, portal_account: person.portal_account };
}

export function workSources(config: AppConfig) {
  const sources = Object.keys(config.slack?.work_tools ?? {}).map(name => config.mcp_servers?.[name]);
  const erp = config.modules?.drive_sync?.settings?.erp_server;
  return config.slack?.team_workspace && erp ? [...sources, erp] : sources;
}

/** Discord chat keys have one token slot. Rotate it on a link or policy change. */
export function teamDiscordToken(config: AppConfig, user: string, bindingToken?: string): string {
  const slack = config.slack;
  const policy = ["team", user, bindingToken, personFor(config, "discord", user), personProfile(config, "discord", user),
    slack?.profile_instructions, slack?.guest_preset, slack?.team_skills, slack?.team_repos, slack?.team_invoice_submissions,
    config.delegation, config.modules?.erp, slack?.work_tools, workSources(config)];
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 32);
}
