import { z } from "zod";
import type { SessionStore } from "../db/sessions.ts";

const NamesSchema = z.array(z.string().max(40)).max(20)
  .transform((names) => [...new Set(names.map((name) => name.trim().replace(/^@/, "").toLowerCase()).filter(Boolean))]);

const key = (profile: string) => `slack_names:${profile}`;

/** The names the bot goes by in Slack besides its own tag; an empty list leaves just the tag. */
export async function slackNames(store: SessionStore, profile: string): Promise<string[]> {
  const saved = await store.getKv(key(profile));
  return saved ? NamesSchema.parse(JSON.parse(saved)) : ["nako"];
}

export async function setSlackNames(store: SessionStore, profile: string, names: unknown): Promise<void> {
  await store.setKv(key(profile), JSON.stringify(NamesSchema.parse(names)));
}

/** Whether the text says one of the names as a word of its own, in any case. */
export function saysName(text: string, names: string[]): boolean {
  return names.some((name) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu").test(text));
}
