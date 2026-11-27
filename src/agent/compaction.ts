/** Token estimates, session-history conversion, and summarizing older turns when the context fills up. */
import { existsSync, readFileSync } from "node:fs";
import type { SessionStore } from "../db/sessions.ts";
import type { MessageRow } from "../db/schemas.ts";
import { messageText } from "../providers/http.ts";
import { type ModelRoute, streamWithFallback } from "../providers/registry.ts";
import type { ChatMessage, ContentPart, ToolCall, UsageStats } from "../providers/types.ts";
import { sniffImageType } from "../tools/vision.ts";

export const COMPACTION_FINISH_REASON = "compaction";
const SUMMARY_PREFIX = "[Compacted conversation summary]\n";
const IMAGE_ATTACH_RE = /\[Image attached at:\s*([^\n\]]+)\]/g;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

/** Rough count: ~4 chars per token plus per-message framing. Good enough to decide when to compact. */
export function estimateTokens(messages: ChatMessage[], systemPrompt = ""): number {
  let chars = systemPrompt.length;
  for (const msg of messages) {
    chars += messageText(msg.content).length + 16;
    for (const call of msg.toolCalls ?? []) chars += call.name.length + JSON.stringify(call.arguments).length;
    if (msg.reasoning) chars += msg.reasoning.length;
  }
  return Math.ceil(chars / 4);
}

export function isSummaryRow(row: MessageRow): boolean {
  return row.role === "system" && row.finish_reason === COMPACTION_FINISH_REASON;
}

export function summaryText(row: MessageRow): string {
  return (row.content ?? "").replace(SUMMARY_PREFIX, "");
}

function parseToolCalls(raw: string | null): ToolCall[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as ToolCall[]) : undefined;
  } catch {
    return undefined;
  }
}

export function hydrateUserImages(text: string): string | ContentPart[] {
  const parts: ContentPart[] = [];
  let matched = false;
  for (const m of text.matchAll(IMAGE_ATTACH_RE)) {
    const filePath = m[1]?.trim();
    if (!filePath || !existsSync(filePath)) continue;
    try {
      const bytes = readFileSync(filePath);
      if (bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) continue;
      const mimeType = sniffImageType(bytes);
      if (!mimeType) continue;
      if (!matched) {
        parts.push({ type: "text", text });
        matched = true;
      }
      parts.push({ type: "image", mimeType, base64: Buffer.from(bytes).toString("base64") });
    } catch {
      // Unreadable image path; keep text as-is.
    }
  }
  return matched ? parts : text;
}

export function rowToMessage(row: MessageRow, options?: { inlineImages?: boolean }): ChatMessage {
  const role = row.role === "assistant" || row.role === "tool" || row.role === "system" ? row.role : "user";
  const raw = row.content ?? "";
  const content = role === "user" && options?.inlineImages ? hydrateUserImages(raw) : raw;
  const msg: ChatMessage = { role, content };
  const calls = parseToolCalls(row.tool_calls);
  if (calls) msg.toolCalls = calls;
  if (row.tool_call_id) msg.toolCallId = row.tool_call_id;
  if (row.tool_name) msg.toolName = row.tool_name;
  if (row.reasoning) msg.reasoning = row.reasoning;
  return msg;
}

/** Active rows split into compaction summaries (oldest first) and the live conversation. */
export function splitHistory(rows: MessageRow[]): { summaries: MessageRow[]; conversation: MessageRow[] } {
  return { summaries: rows.filter(isSummaryRow), conversation: rows.filter((r) => !isSummaryRow(r)) };
}

/** Summaries ride at the end of the system prompt because the store appends them after kept rows. */
export function systemWithSummaries(systemPrompt: string, summaries: MessageRow[]): string {
  if (summaries.length === 0) return systemPrompt;
  const text = summaries.map(summaryText).join("\n\n");
  return `${systemPrompt}\n\n# Summary of earlier conversation (older turns were compacted)\n${text}`;
}

const SUMMARIZER_PROMPT = [
  "You compress an agent conversation so it can continue with less context.",
  "Write a dense summary that keeps: the user's goals and standing instructions, decisions made, facts learned",
  "(paths, ids, commands, numbers), tool results that still matter, work completed, and work still open.",
  "Drop chit-chat and anything superseded. Output only the summary.",
].join(" ");

function transcriptFor(summaries: MessageRow[], rows: MessageRow[]): string {
  const parts = summaries.map((s) => `[Earlier summary]\n${summaryText(s)}`);
  for (const row of rows) {
    const msg = rowToMessage(row);
    const calls = (msg.toolCalls ?? []).map((c) => `\n[tool call ${c.name} ${JSON.stringify(c.arguments)}]`).join("");
    const label = msg.role === "tool" ? `tool result (${msg.toolName ?? msg.toolCallId ?? ""})` : msg.role;
    parts.push(`[${label}]\n${messageText(msg.content)}${calls}`);
  }
  return parts.join("\n\n");
}

export type CompactionOptions = {
  store: SessionStore;
  sessionId: string;
  routes: ModelRoute[];
  systemPrompt: string;
  contextWindow: number;
  /** Compact once the estimate passes this share of the window. */
  thresholdRatio?: number;
  /** Share of the window the kept recent turns may use after compacting. */
  keepRatio?: number;
  signal?: AbortSignal;
};

export type CompactionResult = {
  compacted: boolean;
  tokensBefore: number;
  compactedThroughId?: number;
  summary?: string;
  usage?: UsageStats;
};

export async function compactIfNeeded(opts: CompactionOptions): Promise<CompactionResult> {
  const rows = await opts.store.getMessages(opts.sessionId, { activeOnly: true });
  const { summaries, conversation } = splitHistory(rows);
  const messages = conversation.map((r) => rowToMessage(r));
  const tokensBefore = estimateTokens(messages, systemWithSummaries(opts.systemPrompt, summaries));
  const threshold = opts.contextWindow * (opts.thresholdRatio ?? 0.8);
  if (tokensBefore <= threshold) return { compacted: false, tokensBefore };

  // Cut only right before a user message, so a tool call is never split from its result.
  const keepBudget = opts.contextWindow * (opts.keepRatio ?? 0.3);
  const userStarts = conversation.flatMap((r, i) => (r.role === "user" && i > 0 ? [i] : []));
  if (userStarts.length === 0) return { compacted: false, tokensBefore };
  const cut = userStarts.find((i) => estimateTokens(messages.slice(i)) <= keepBudget) ?? userStarts.at(-1)!;

  const region = conversation.slice(0, cut);
  const throughId = region.at(-1)!.id;
  const foldedSummaries = summaries.filter((s) => s.id <= throughId);

  let summary = "";
  let usage: UsageStats | undefined;
  for await (const { route, event } of streamWithFallback(opts.routes, {
    systemPrompt: SUMMARIZER_PROMPT,
    messages: [{ role: "user", content: transcriptFor(foldedSummaries, region) }],
    maxTokens: 8_000,
    signal: opts.signal,
  })) {
    if (event.type === "text-delta") summary += event.text;
    else if (event.type === "usage") {
      usage = event.usage;
      await opts.store.recordUsage({ sessionId: opts.sessionId, model: route.model, provider: route.provider, ...event.usage });
    }
  }
  summary = summary.trim();
  if (!summary) throw new Error("Compaction produced an empty summary");

  await opts.store.markMessagesCompacted(opts.sessionId, throughId, summary);
  return { compacted: true, tokensBefore, compactedThroughId: throughId, summary, usage };
}
