import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { prompt } from "../../../../agent/src/prompts/index.ts";

const SILENCE = /^NO_REPLY(?:\s+:([a-z0-9_+'-]+):)?$/;

/** Reads a reply that posts nothing, with the emoji to react with if it names one. */
export function slackSilence(text: string): { emoji?: string } | null {
  const match = SILENCE.exec(text.trim());
  return match && { emoji: match[1] };
}

/** Slack's rules and notes, the same text whoever talks. They replace the copy older chats saved in their system prompt. */
export function slackRules(config: AppConfig, ...notes: (string | undefined)[]): string {
  return [prompt(config, "slack.intro"), slackReply(config), prompt(config, "slack.sender"), ...notes].filter(Boolean).join("\n\n");
}

/** For chats, where a message that needs no answer gets a reaction. */
export const slackReply = (config: AppConfig) => prompt(config, "slack.reply", { finish: prompt(config, "slack.finish") });
/** For scheduled posts, which have no message to react to. */
export const slackSilenceRule = (config?: AppConfig) => prompt(config, "slack.scheduled", { finish: prompt(config, "slack.finish") });
