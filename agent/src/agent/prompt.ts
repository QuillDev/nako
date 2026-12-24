/**
 * The session prompt keeps instructions and a snapshot of the skill index. Names and
 * descriptions help the model pick a skill; the agent loads the current body on demand.
 */
import type { WorkAccounts } from "../db/work.ts";
import { describeGoogle, type GoogleAccount } from "../providers/google-oauth.ts";
import { type AppConfig, loadSoulPrompt } from "../config/index.ts";
import { prompt } from "../prompts/index.ts";

// Bump only when existing conversations must hand off (e.g. retired tools), not for ordinary wording edits.
export const SYSTEM_PROMPT_VERSION = 1;

type SkillIndex = { list(): { name: string; description: string; category?: string | null }[] };

export type BuildSystemPromptOptions = {
  rootHome: string;
  config: AppConfig;
  skills?: SkillIndex;
  workAccounts?: WorkAccounts;
  googleAccount?: GoogleAccount | null;
  /** Defaults to SOUL.md in the root home. */
  soul?: string;
  /** Appended verbatim after everything else (platform hints, caller additions). */
  extra?: string;
};

function skillsIndex(config: AppConfig, skills: SkillIndex): string {
  const list = skills.list();
  if (list.length === 0) return "";
  const groups = new Map<string, string[]>();
  for (const s of list) {
    const key = s.category ?? "";
    groups.set(key, [...(groups.get(key) ?? []), `${key ? "    " : "  "}- ${s.name}: ${s.description}`]);
  }
  const lines: string[] = [];
  for (const [category, entries] of [...groups.entries()].toSorted((a, b) => a[0].localeCompare(b[0]))) {
    if (category) lines.push(`  ${category}:`);
    lines.push(...entries);
  }
  return [
    "## Skills",
    prompt(config, "agent.skills"),
    "<available_skills>",
    ...lines,
    "</available_skills>",
  ].join("\n");
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const { config } = opts;
  const sections: string[] = [];
  const soul = opts.soul ?? loadSoulPrompt(opts.rootHome);
  if (soul) sections.push(soul);

  sections.push(prompt(config, "safety.coworker_requests"));
  if (opts.workAccounts) {
    const replaced = (["github", "erp"] as const).filter(service => opts.workAccounts![service] && opts.workAccounts![service] !== "blocked");
    if (replaced.length) sections.push(prompt(config, "accounts.exception", { services: replaced.join(", ") }));
    if (opts.workAccounts.google && opts.workAccounts.google !== "blocked") {
      const detail = opts.googleAccount ? describeGoogle(opts.googleAccount) : "their connected Google account";
      sections.push(prompt(config, "accounts.google", { account: detail, label: opts.googleAccount?.label ?? "<email>" }));
    }
  }
  if (opts.skills) {
    const index = skillsIndex(opts.config, opts.skills);
    if (index) sections.push(index);
  }
  if (opts.extra) sections.push(opts.extra);
  return sections.join("\n\n");
}
