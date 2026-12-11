/**
 * OpenAI-protocol streaming clients: Chat Completions (OpenAI, OpenRouter, any compatible base URL)
 * and the Responses API (OpenAI, and the ChatGPT-subscription Codex backend).
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  APICallError,
  InvalidResponseDataError,
  type LanguageModelV4Prompt,
  type LanguageModelV4StreamPart,
  type LanguageModelV4ToolResultOutput,
} from "@ai-sdk/provider";
import type { CredentialSource } from "./anthropic.ts";
import type { Credential } from "./auth.ts";
import { type FetchLike, ProviderHttpError, messageText, parseJsonObject, postJson, readSse } from "./http.ts";
import type { ChatMessage, CompletionRequest, ContentPart, ProviderClient, StreamEvent, ToolCall, UsageStats } from "./types.ts";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

export type OpenAIClientOptions = {
  id?: string;
  baseUrl?: string;
  credentials: CredentialSource;
  fetch?: FetchLike;
  headers?: Record<string, string>;
};

type Json = Record<string, unknown>;

function bearer(cred: Credential): string {
  if (cred.kind === "api-key") return cred.apiKey;
  if (cred.kind === "oauth") return cred.accessToken;
  throw new Error("OpenAI-protocol providers need an API key or OAuth token");
}

async function openWithRefresh(
  fetchImpl: FetchLike,
  id: string,
  url: string,
  credentials: CredentialSource,
  headersFor: (cred: Credential) => Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  let cred = await credentials.get();
  for (let attempt = 0; ; attempt++) {
    try {
      return await postJson(fetchImpl, id, url, headersFor(cred), body, signal);
    } catch (error) {
      if (attempt === 0 && error instanceof ProviderHttpError && error.status === 401 && credentials.refresh) {
        cred = await credentials.refresh();
        continue;
      }
      throw error;
    }
  }
}

/**
 * A tool result as AI SDK output. An image result becomes content parts so the model sees the pixels;
 * text-only results stay the plain text form, which serializes exactly as before.
 */
function toolResultOutput(content: string | ContentPart[]): LanguageModelV4ToolResultOutput {
  if (typeof content === "string" || !content.some((part) => part.type === "image")) {
    return { type: "text", value: messageText(content) };
  }
  return {
    type: "content",
    value: content.map((part) =>
      part.type === "text"
        ? { type: "text" as const, text: part.text }
        : { type: "file" as const, mediaType: part.mimeType, data: { type: "data" as const, data: part.base64 } },
    ),
  };
}

/** Responses takes text, image or file parts in a function output; text-only results stay a plain string. */
function responsesOutput(content: string | ContentPart[]): string | Json[] {
  if (typeof content === "string" || !content.some((part) => part.type === "image")) return messageText(content);
  return content.map((part) =>
    part.type === "text"
      ? { type: "input_text", text: part.text }
      : { type: "input_image", image_url: `data:${part.mimeType};base64,${part.base64}` },
  );
}

/** Our history as the AI SDK prompt; reasoning is not replayed, as before. */
function toPrompt(systemPrompt: string | undefined, messages: ChatMessage[]): LanguageModelV4Prompt {
  const out: LanguageModelV4Prompt = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
  for (const msg of messages) {
    if (msg.role === "system") {
      out.push({ role: "system", content: messageText(msg.content) });
    } else if (msg.role === "tool") {
      const output = toolResultOutput(msg.content);
      out.push({ role: "tool", content: [{ type: "tool-result", toolCallId: msg.toolCallId ?? "", toolName: msg.toolName ?? "", output }] });
    } else if (msg.role === "assistant") {
      const text = messageText(msg.content);
      out.push({
        role: "assistant",
        content: [
          ...(text ? [{ type: "text" as const, text }] : []),
          ...(msg.toolCalls ?? []).map((c) => ({ type: "tool-call" as const, toolCallId: c.id, toolName: c.name, input: c.arguments })),
        ],
      });
    } else {
      const parts = typeof msg.content === "string" ? [{ type: "text" as const, text: msg.content }] : msg.content;
      out.push({
        role: "user",
        content: parts.map((part) =>
          part.type === "text" ? part : { type: "file" as const, mediaType: part.mimeType, data: { type: "data" as const, data: part.base64 } },
        ),
      });
    }
  }
  return out;
}

/** AI SDK errors as ours, so fallback, retry and context-overflow checks keep working. */
function providerError(provider: string, error: unknown): unknown {
  if (APICallError.isInstance(error)) {
    if (error.statusCode === undefined) return new TypeError(error.message);
    const retry = Number(error.responseHeaders?.["retry-after"]);
    return new ProviderHttpError(provider, error.statusCode, error.responseBody ?? error.message, Number.isFinite(retry) ? retry : null);
  }
  if (error && typeof error === "object" && !(error instanceof Error) && "message" in error) {
    const err = error as Json;
    return new ProviderHttpError(provider, Number(err.code) || 500, String(err.message));
  }
  return error;
}

/** One AI SDK stream part as our stream events. */
function streamEvents(part: LanguageModelV4StreamPart): StreamEvent[] {
  switch (part.type) {
    case "text-delta":
      return part.delta ? [{ type: "text-delta", text: part.delta }] : [];
    case "reasoning-delta":
      return part.delta ? [{ type: "reasoning-delta", text: part.delta }] : [];
    case "tool-call":
      return [{ type: "tool-call", call: { id: part.toolCallId, name: part.toolName, arguments: parseJsonObject(part.input) } }];
    case "error":
      // A stream that just stops without a finish reason still finished, as it always has here.
      if (InvalidResponseDataError.isInstance(part.error)) return [];
      throw part.error;
    case "finish": {
      const raw = part.usage.raw as Json | undefined;
      const done: StreamEvent = { type: "done", finishReason: part.finishReason.raw ?? "stop" };
      if (!raw) return [done];
      const cached = (raw.prompt_tokens_details as Json | undefined)?.cached_tokens !== undefined;
      const usage: UsageStats = {
        inputTokens: part.usage.inputTokens.total ?? 0,
        outputTokens: part.usage.outputTokens.total ?? 0,
        cacheReadTokens: cached ? part.usage.inputTokens.cacheRead : undefined,
        reasoningTokens: part.usage.outputTokens.reasoning ?? 0,
      };
      return [{ type: "usage", usage }, done];
    }
    default:
      return [];
  }
}

/** Any OpenAI-compatible Chat Completions endpoint (OpenRouter, Fireworks, custom base URLs), via the AI SDK. */
export class OpenAIChatClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike | undefined;
  readonly #headers: Record<string, string>;

  constructor(options: OpenAIClientOptions) {
    this.id = options.id ?? "openai";
    this.#baseUrl = options.baseUrl ?? OPENAI_BASE_URL;
    this.#credentials = options.credentials;
    this.#fetch = options.fetch;
    this.#headers = options.headers ?? {};
  }

  async #open(cred: Credential, req: CompletionRequest) {
    const model = createOpenAICompatible({
      name: this.id,
      baseURL: this.#baseUrl,
      apiKey: bearer(cred),
      headers: this.#headers,
      fetch: this.#fetch as typeof fetch | undefined,
      includeUsage: true,
      // Without this the SDK stringifies a multipart tool result and the model never sees the image.
      supportsMultiPartToolContent: true,
    }).chatModel(req.model);
    return model.doStream({
      prompt: toPrompt(req.systemPrompt, req.messages),
      tools: req.tools?.map((t) => ({ type: "function" as const, name: t.name, description: t.description, inputSchema: t.inputSchema })),
      maxOutputTokens: req.maxTokens,
      temperature: req.temperature,
      providerOptions: req.reasoningEffort ? { openaiCompatible: { reasoningEffort: req.reasoningEffort } } : undefined,
      abortSignal: req.signal,
    });
  }

  async #connect(req: CompletionRequest) {
    let cred = await this.#credentials.get();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#open(cred, req);
      } catch (error) {
        const mapped = providerError(this.id, error);
        if (attempt === 0 && mapped instanceof ProviderHttpError && mapped.status === 401 && this.#credentials.refresh) {
          cred = await this.#credentials.refresh();
          continue;
        }
        throw mapped;
      }
    }
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const opened = await this.#connect(req);
    try {
      for await (const part of opened.stream as unknown as AsyncIterable<LanguageModelV4StreamPart>) yield* streamEvents(part);
    } catch (error) {
      throw providerError(this.id, error);
    }
  }
}

function num(value: unknown): number {
  return Number(value ?? 0) || 0;
}

export function toResponsesInput(messages: ChatMessage[]): { instructions: string[]; input: Json[] } {
  const instructions: string[] = [];
  const input: Json[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      instructions.push(messageText(msg.content));
    } else if (msg.role === "user") {
      const parts =
        typeof msg.content === "string"
          ? [{ type: "input_text", text: msg.content }]
          : msg.content.map((p) =>
              p.type === "text" ? { type: "input_text", text: p.text } : { type: "input_image", image_url: `data:${p.mimeType};base64,${p.base64}` },
            );
      input.push({ role: "user", content: parts });
    } else if (msg.role === "assistant") {
      const text = messageText(msg.content);
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      for (const call of msg.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
      }
    } else {
      input.push({ type: "function_call_output", call_id: msg.toolCallId ?? "", output: responsesOutput(msg.content) });
    }
  }
  return { instructions, input };
}

export type OpenAIResponsesOptions = OpenAIClientOptions & {
  /** ChatGPT-subscription Codex backend: no max_output_tokens, store=false, account headers from the JWT. */
  codex?: boolean;
};

export class OpenAIResponsesClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike;
  readonly #headers: Record<string, string>;
  readonly #codex: boolean;

  constructor(options: OpenAIResponsesOptions) {
    this.#codex = options.codex ?? false;
    this.id = options.id ?? (this.#codex ? "openai-codex" : "openai");
    this.#baseUrl = (options.baseUrl ?? (this.#codex ? CODEX_BASE_URL : OPENAI_BASE_URL)).replace(/\/+$/, "");
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
    this.#headers = options.headers ?? {};
  }

  #headersFor(cred: Credential, sessionId: string | undefined): Record<string, string> {
    const headers: Record<string, string> = { authorization: `Bearer ${bearer(cred)}`, accept: "text/event-stream" };
    if (this.#codex) {
      headers.originator = "nako-agent";
      // The Codex backend keeps a chat's prompt cache on the server this header picks.
      if (sessionId) headers.session_id = sessionId;
      headers["user-agent"] = "nako-bun";
      if (cred.kind === "oauth" && cred.accountId) headers["ChatGPT-Account-ID"] = cred.accountId;
    }
    return { ...headers, ...this.#headers };
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const converted = toResponsesInput(req.messages);
    const instructions = [req.systemPrompt ?? "", ...converted.instructions].filter(Boolean).join("\n\n");
    const body: Json = {
      model: req.model,
      stream: true,
      store: false,
      instructions,
      input: converted.input,
    };
    if (req.sessionId) body.prompt_cache_key = req.sessionId;
    if (req.tools?.length) {
      // Responses defaults `strict` to true, which forces models to populate every optional parameter.
      body.tools = req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema, strict: false }));
      body.tool_choice = "auto";
      body.parallel_tool_calls = true;
    }
    if (this.#codex && req.serviceTier) body.service_tier = req.serviceTier;
    if (req.reasoningEffort) body.reasoning = { effort: req.reasoningEffort, summary: "auto" };
    if (req.maxTokens !== undefined && !this.#codex) body.max_output_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;

    const res = await openWithRefresh(this.#fetch, this.id, `${this.#baseUrl}/responses`, this.#credentials, (c) => this.#headersFor(c, req.sessionId), body, req.signal);

    const decoder = new ResponsesStreamDecoder(this.id);
    for await (const sse of readSse(res.body)) {
      if (sse.data === "[DONE]") break;
      yield* decoder.handle(sse.data, sse.event);
    }
    yield* decoder.finish();
  }
}

function textEvent(type: "text-delta" | "reasoning-delta", delta: unknown): StreamEvent[] {
  return typeof delta === "string" && delta ? [{ type, text: delta }] : [];
}

/** Responses API events → stream events. A call is emitted once, from output_item.done or completed. */
class ResponsesStreamDecoder {
  readonly #provider: string;
  readonly #pending = new Map<string, { callId: string; name: string; args: string }>();
  readonly #emitted = new Set<string>();
  #usage: UsageStats | null = null;
  #finishReason = "stop";

  constructor(provider: string) {
    this.#provider = provider;
  }

  handle(raw: string, sseEvent: string): StreamEvent[] {
    const ev = parseJsonObject(raw);
    const type = String(ev.type ?? sseEvent);
    switch (type) {
      case "response.output_text.delta":
        return textEvent("text-delta", ev.delta);
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        return textEvent("reasoning-delta", ev.delta);
      case "response.output_item.added":
        this.#added((ev.item ?? {}) as Json);
        return [];
      case "response.function_call_arguments.delta":
        this.#argsDelta(String(ev.item_id), ev.delta);
        return [];
      case "response.output_item.done":
        return this.#callEvents([(ev.item ?? {}) as Json]);
      case "response.completed":
      case "response.incomplete":
        return this.#completed(type, (ev.response ?? {}) as Json);
      case "response.failed":
      case "error":
        throw this.#error(((ev.response as Json | undefined)?.error ?? ev.error ?? ev) as Json, raw);
      default:
        return [];
    }
  }

  #added(item: Json): void {
    if (item.type !== "function_call") return;
    this.#pending.set(String(item.id ?? item.call_id), { callId: String(item.call_id ?? ""), name: String(item.name ?? ""), args: "" });
  }

  #argsDelta(itemId: string, delta: unknown): void {
    const entry = this.#pending.get(itemId);
    if (entry && typeof delta === "string") entry.args += delta;
  }

  #toCall(item: Json): ToolCall | null {
    if (item.type !== "function_call") return null;
    const itemId = String(item.id ?? item.call_id ?? "");
    if (this.#emitted.has(itemId)) return null;
    this.#emitted.add(itemId);
    const partial = this.#pending.get(itemId);
    const args = typeof item.arguments === "string" && item.arguments ? item.arguments : (partial?.args ?? "");
    return { id: String(item.call_id ?? partial?.callId ?? itemId), name: String(item.name ?? partial?.name ?? ""), arguments: parseJsonObject(args) };
  }

  #callEvents(items: Json[]): StreamEvent[] {
    const out: StreamEvent[] = [];
    for (const item of items) {
      const call = this.#toCall(item);
      if (call) out.push({ type: "tool-call", call });
    }
    if (out.length > 0) this.#finishReason = "tool_calls";
    return out;
  }

  #completed(type: string, response: Json): StreamEvent[] {
    const out = this.#callEvents((response.output as Json[] | undefined) ?? []);
    if (type === "response.incomplete") this.#finishReason = "length";
    const u = (response.usage ?? {}) as Json;
    const inDetails = (u.input_tokens_details ?? {}) as Json;
    const outDetails = (u.output_tokens_details ?? {}) as Json;
    this.#usage = {
      inputTokens: num(u.input_tokens),
      outputTokens: num(u.output_tokens),
      cacheReadTokens: typeof inDetails.cached_tokens === "number" ? inDetails.cached_tokens : undefined,
      reasoningTokens: num(outDetails.reasoning_tokens),
    };
    return out;
  }

  #error(err: Json, raw: string): ProviderHttpError {
    const code = String(err.code ?? "");
    const status = code === "rate_limit_exceeded" ? 429 : code === "" || code.includes("server") ? 500 : 400;
    return new ProviderHttpError(this.#provider, status, String(err.message ?? raw));
  }

  finish(): StreamEvent[] {
    const out: StreamEvent[] = this.#usage ? [{ type: "usage", usage: this.#usage }] : [];
    out.push({ type: "done", finishReason: this.#finishReason });
    return out;
  }
}
