/** Builds the system prompt: the profile instructions, memory, skills index and platform instructions for a new conversation. */
import { loadSoulPrompt } from "../config/index.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { SkillsStore } from "../skills/store.ts";

export type BuildSystemPromptOptions = {
  profileHome: string;
  memory?: MemoryStore;
  skills?: SkillsStore;
  /** Defaults to SOUL.md in the profile home. */
  soul?: string;
  memoryEnabled?: boolean;
  userProfileEnabled?: boolean;
  /** Appended verbatim after everything else (platform hints, caller additions). */
  extra?: string;
};

const RULE = "═".repeat(46);

function memoryBlock(title: string, rendered: { text: string; chars: number; limit: number }): string {
  const pct = rendered.limit > 0 ? Math.round((rendered.chars / rendered.limit) * 100) : 0;
  return [RULE, `${title} [${pct}% — ${rendered.chars.toLocaleString("en-US")}/${rendered.limit.toLocaleString("en-US")} chars]`, RULE, rendered.text].join("\n");
}

function skillsIndex(skills: SkillsStore): string {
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
  const soul = opts.soul ?? loadSoulPrompt(opts.profileHome);
  if (soul) sections.push(soul);

  if (opts.memory && opts.memoryEnabled !== false) {
    const rendered = opts.memory.render("memory");
    if (rendered.text) sections.push(memoryBlock("MEMORY (your personal notes)", rendered));
  }
  if (opts.memory && opts.userProfileEnabled !== false) {
    const rendered = opts.memory.render("user");
    if (rendered.text) sections.push(memoryBlock("USER PROFILE (who the user is)", rendered));
  }
  if (opts.skills) {
    const index = skillsIndex(opts.skills);
    if (index) sections.push(index);
  }
  if (opts.extra) sections.push(opts.extra);
  return sections.join("\n\n");
}
