/**
 * OpenAI-protocol streaming clients: Chat Completions (OpenAI, OpenRouter, any compatible base URL)
 * and the Responses API (OpenAI, and the ChatGPT-subscription Codex backend).
 */
import type { CredentialSource } from "./anthropic.ts";
import type { Credential } from "./auth.ts";
import { type FetchLike, ProviderHttpError, messageText, parseJsonObject, postJson, readSse } from "./http.ts";
import type { ChatMessage, CompletionRequest, ContentPart, ProviderClient, StreamEvent, ToolCall, UsageStats } from "./types.ts";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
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

function chatContent(content: string | ContentPart[]): string | Json[] {
  if (typeof content === "string") return content;
  return content.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.base64}` } },
  );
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

export function toChatMessages(systemPrompt: string | undefined, messages: ChatMessage[]): Json[] {
  const out: Json[] = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
  for (const msg of messages) {
    if (msg.role === "tool") {
      out.push({ role: "tool", tool_call_id: msg.toolCallId ?? "", content: chatContent(msg.content) });
    } else if (msg.role === "assistant") {
      const entry: Json = { role: "assistant", content: messageText(msg.content) || null };
      if (msg.toolCalls?.length) {
        entry.tool_calls = msg.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        }));
      }
      out.push(entry);
    } else {
      out.push({ role: msg.role, content: chatContent(msg.content) });
    }
  }
  return out;
}

export class OpenAIChatClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike;
  readonly #headers: Record<string, string>;

  constructor(options: OpenAIClientOptions) {
    this.id = options.id ?? "openai";
    this.#baseUrl = (options.baseUrl ?? OPENAI_BASE_URL).replace(/\/+$/, "");
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
    this.#headers = options.headers ?? {};
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const body: Json = {
      model: req.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: toChatMessages(req.systemPrompt, req.messages),
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;

    const res = await openWithRefresh(
      this.#fetch,
      this.id,
      `${this.#baseUrl}/chat/completions`,
      this.#credentials,
      (cred) => ({ authorization: `Bearer ${bearer(cred)}`, accept: "text/event-stream", ...this.#headers }),
      body,
      req.signal,
    );

    const decoder = new ChatStreamDecoder(this.id);
    for await (const sse of readSse(res.body)) {
      if (sse.data === "[DONE]") break;
      yield* decoder.handle(sse.data);
    }
    yield* decoder.finish();
  }
}

function num(value: unknown): number {
  return Number(value ?? 0) || 0;
}

/** Chat Completions chunks → stream events; tool-call fragments are joined by index. */
class ChatStreamDecoder {
  readonly #provider: string;
  readonly #calls = new Map<number, { id: string; name: string; args: string }>();
  #usage: UsageStats | null = null;
  #finishReason = "stop";

  constructor(provider: string) {
    this.#provider = provider;
  }

  handle(raw: string): StreamEvent[] {
    const chunk = parseJsonObject(raw);
    if (chunk.error) {
      const err = chunk.error as Json;
      throw new ProviderHttpError(this.#provider, Number(err.code) || 500, String(err.message ?? raw));
    }
    if (chunk.usage && typeof chunk.usage === "object") this.#usage = chatUsage(chunk.usage as Json);
    const choice = ((chunk.choices as Json[] | undefined) ?? [])[0];
    if (!choice) return [];
    if (typeof choice.finish_reason === "string") this.#finishReason = choice.finish_reason;
    const delta = (choice.delta ?? {}) as Json;
    for (const tc of (delta.tool_calls as Json[] | undefined) ?? []) this.#toolFragment(tc);
    const out: StreamEvent[] = [];
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning) out.push({ type: "reasoning-delta", text: reasoning });
    if (typeof delta.content === "string" && delta.content) out.push({ type: "text-delta", text: delta.content });
    return out;
  }

  #toolFragment(tc: Json): void {
    const index = num(tc.index);
    const fn = (tc.function ?? {}) as Json;
    const entry = this.#calls.get(index) ?? { id: "", name: "", args: "" };
    if (typeof tc.id === "string" && tc.id) entry.id = tc.id;
    if (typeof fn.name === "string") entry.name += fn.name;
    if (typeof fn.arguments === "string") entry.args += fn.arguments;
    this.#calls.set(index, entry);
  }

  finish(): StreamEvent[] {
    const out: StreamEvent[] = [...this.#calls.entries()]
      .toSorted((x, y) => x[0] - y[0])
      .map(([index, c]) => ({ type: "tool-call", call: { id: c.id || `call_${index}`, name: c.name, arguments: parseJsonObject(c.args) } }));
    if (this.#usage) out.push({ type: "usage", usage: this.#usage });
    out.push({ type: "done", finishReason: this.#finishReason });
    return out;
  }
}

function chatUsage(u: Json): UsageStats {
  const promptDetails = (u.prompt_tokens_details ?? {}) as Json;
  const completionDetails = (u.completion_tokens_details ?? {}) as Json;
  return {
    inputTokens: num(u.prompt_tokens),
    outputTokens: num(u.completion_tokens),
    cacheReadTokens: typeof promptDetails.cached_tokens === "number" ? promptDetails.cached_tokens : undefined,
    reasoningTokens: num(completionDetails.reasoning_tokens),
  };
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

  #headersFor(cred: Credential): Record<string, string> {
    const headers: Record<string, string> = { authorization: `Bearer ${bearer(cred)}`, accept: "text/event-stream" };
    if (this.#codex) {
      headers.originator = "nako-agent";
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
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema }));
      body.tool_choice = "auto";
      body.parallel_tool_calls = true;
    }
    if (this.#codex && req.serviceTier) body.service_tier = req.serviceTier;
    if (req.reasoningEffort) body.reasoning = { effort: req.reasoningEffort, summary: "auto" };
    if (req.maxTokens !== undefined && !this.#codex) body.max_output_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;

    const res = await openWithRefresh(this.#fetch, this.id, `${this.#baseUrl}/responses`, this.#credentials, (c) => this.#headersFor(c), body, req.signal);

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
