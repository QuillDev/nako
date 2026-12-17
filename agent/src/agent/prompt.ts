/** Builds the system prompt: the assistant instructions, skills index and platform instructions for a new conversation. */
import { loadSoulPrompt } from "../config/index.ts";

type SkillIndex = { list(): { name: string; description: string; category?: string | null }[] };

export type BuildSystemPromptOptions = {
  rootHome: string;
  skills?: SkillIndex;
  /** Defaults to SOUL.md in the root home. */
  soul?: string;
  /** Appended verbatim after everything else (platform hints, caller additions). */
  extra?: string;
};

function skillsIndex(skills: SkillIndex): string {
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
    "Before replying, scan the skills below. If one matches or is partially relevant, load it with skill_view(name) and follow it.",
    "<available_skills>",
    ...lines,
    "</available_skills>",
  ].join("\n");
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): string {
  const sections: string[] = [];
  const soul = opts.soul ?? loadSoulPrompt(opts.rootHome);
  if (soul) sections.push(soul);

  if (opts.skills) {
    const index = skillsIndex(opts.skills);
    if (index) sections.push(index);
  }
  if (opts.extra) sections.push(opts.extra);
  return sections.join("\n\n");
}
