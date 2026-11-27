import type { z } from "zod";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; base64: string };

export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  reasoning?: string;
};

export type UsageStats = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
};

export type ToolSchemaSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type CompletionRequest = {
  model: string;
  systemPrompt?: string;
  messages: ChatMessage[];
  tools?: ToolSchemaSpec[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
};

export type StreamEvent =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "tool-call"; call: ToolCall }
  | { type: "usage"; usage: UsageStats }
  | { type: "done"; finishReason: string };

export type CompletionResponse = {
  text: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage: UsageStats;
};

export interface ProviderClient {
  readonly id: string;
  stream(req: CompletionRequest): AsyncIterable<StreamEvent>;
}

export type ToolContext = {
  sessionId: string;
  profileName: string;
  profileHome: string;
  cwd: string;
  signal?: AbortSignal;
  onToolProgress?: (line: string) => void;
};

export type ToolDefinition<TInput extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  parameters: TInput;
  deferred?: boolean;
  source?: string;
  execute: (args: z.infer<TInput>, ctx: ToolContext) => Promise<unknown>;
};
