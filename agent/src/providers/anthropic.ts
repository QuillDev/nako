/** Anthropic Messages API (/v1/messages) streaming client for API keys and Claude subscription OAuth. */
import type { Credential } from "./auth.ts";
import { type FetchLike, ProviderHttpError, parseJsonObject, postJson, readSse } from "./http.ts";
import { fitImageForModel, MAX_IMAGE_BASE64_BYTES } from "../tools/vision.ts";
import type { ChatMessage, CompletionRequest, ContentPart, ProviderClient, StreamEvent, UsageStats } from "./types.ts";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const CLAUDE_CODE_SYSTEM_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";
const COMMON_BETAS = ["interleaved-thinking-2025-05-14", "fine-grained-tool-streaming-2025-05-14"];
const OAUTH_BETAS = ["claude-code-20250219", "oauth-2025-04-20"];
const CLAUDE_CODE_VERSION_FALLBACK = "2.1.74";
const CACHE = { type: "ephemeral" } as const;

export type CredentialSource = {
  get: () => Promise<Credential>;
  /** Called once after a 401 to get a fresh credential (OAuth refresh). */
  refresh?: () => Promise<Credential>;
};

export type AnthropicClientOptions = {
  id?: string;
  baseUrl?: string;
  credentials: CredentialSource;
  fetch?: FetchLike;
  defaultMaxTokens?: number;
  /** Claude Code version sent as the OAuth user agent; detected from `claude --version` when omitted. */
  claudeCodeVersion?: string;
};

type Block = Record<string, unknown>;
type WireMessage = { role: "user" | "assistant"; content: Block[] };

let detectedClaudeVersion: string | undefined;
function claudeCodeVersion(): string {
  if (detectedClaudeVersion) return detectedClaudeVersion;
  const claude = Bun.which("claude");
  const out = claude ? Bun.spawnSync([claude, "--version"], { stdout: "pipe", stderr: "ignore" }) : null;
  const match = out ? /(\d+\.\d+\.\d+)/.exec(out.stdout.toString()) : null;
  detectedClaudeVersion = match?.[1] ?? CLAUDE_CODE_VERSION_FALLBACK;
  return detectedClaudeVersion;
}

export function anthropicHeaders(cred: Credential, version?: string): Record<string, string> {
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (cred.kind === "api-key") {
    headers["x-api-key"] = cred.apiKey;
    headers["anthropic-beta"] = COMMON_BETAS.join(",");
  } else if (cred.kind === "oauth") {
    headers.authorization = `Bearer ${cred.accessToken}`;
    headers["anthropic-beta"] = [...COMMON_BETAS, ...OAUTH_BETAS].join(",");
    headers["user-agent"] = `claude-code/${version ?? claudeCodeVersion()} (external, cli)`;
    headers["x-app"] = "cli";
  } else {
    throw new Error("Anthropic needs an API key or an OAuth token");
  }
  return headers;
}

/** Native ids for the API: Nako's `[1m]` context suffix is a routing hint, not part of the model id. */
export function anthropicModelId(model: string): string {
  return model.replace(/\[1m\]$/, "");
}

/**
 * OAuth billing treats single-underscore `mcp_` tool names as a third-party fingerprint, so they go
 * over the wire as `mcp__…` and are mapped back on the way in.
 */
function wireToolName(name: string, oauth: boolean): string {
  return oauth && name.startsWith("mcp_") && !name.startsWith("mcp__") ? `mcp__${name.slice(4)}` : name;
}

function contentBlocks(content: string | ContentPart[]): Block[] {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  return content.filter((part) => part.type !== "text" || part.text.trim()).map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.base64 } },
  );
}

function needsImageFit(part: ContentPart): boolean {
  return part.type === "image" && (part.base64.length > MAX_IMAGE_BASE64_BYTES || part.mimeType === "image/bmp");
}

/** Shrinks any image part over Anthropic's 5 MB base64 ceiling (including older rows already in history). */
export async function fitAnthropicImages(messages: ChatMessage[]): Promise<ChatMessage[]> {
  if (!messages.some((m) => Array.isArray(m.content) && m.content.some(needsImageFit))) return messages;
  return Promise.all(messages.map(async (msg) => {
    if (!Array.isArray(msg.content) || !msg.content.some(needsImageFit)) return msg;
    const content = await Promise.all(msg.content.map(async (part): Promise<ContentPart> => {
      if (!needsImageFit(part) || part.type !== "image") return part;
      const fitted = await fitImageForModel(Buffer.from(part.base64, "base64"), part.mimeType);
      return fitted ? { type: "image", ...fitted } : { type: "text", text: "[Image omitted: exceeded 5MB API limit]" };
    }));
    return { ...msg, content };
  }));
}

export function toAnthropicMessages(messages: ChatMessage[], oauth: boolean): { system: string[]; messages: WireMessage[] } {
  const system: string[] = [];
  const out: WireMessage[] = [];
  const push = (role: "user" | "assistant", blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = out.at(-1);
    if (last?.role !== role) out.push({ role, content: blocks });
    else {
      // With thinking on, an assistant message must start with its thinking block.
      const thinking = blocks.filter(block => block.type === "thinking");
      last.content = [...thinking, ...last.content, ...blocks.filter(block => block.type !== "thinking")];
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = typeof msg.content === "string" ? msg.content : contentBlocks(msg.content).map((b) => b.text).join("");
      if (text) system.push(text);
    } else if (msg.role === "user") {
      push("user", contentBlocks(msg.content));
    } else if (msg.role === "tool") {
      const text = typeof msg.content === "string" ? msg.content : contentBlocks(msg.content);
      push("user", [{ type: "tool_result", tool_use_id: msg.toolCallId ?? "", content: text }]);
    } else {
      const blocks: Block[] = [];
      if (msg.reasoning && msg.reasoningSignature) {
        blocks.push({ type: "thinking", thinking: msg.reasoning, signature: msg.reasoningSignature });
      }
      blocks.push(...contentBlocks(msg.content));
      for (const call of msg.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: wireToolName(call.name, oauth), input: call.arguments });
      }
      push("assistant", blocks);
    }
  }
  return { system, messages: out };
}

export class AnthropicClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike;
  readonly #defaultMaxTokens: number;
  readonly #claudeCodeVersion: string | undefined;

  constructor(options: AnthropicClientOptions) {
    this.id = options.id ?? "anthropic";
    this.#baseUrl = (options.baseUrl ?? ANTHROPIC_BASE_URL).replace(/\/+$/, "");
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
    this.#defaultMaxTokens = options.defaultMaxTokens ?? 32_000;
    this.#claudeCodeVersion = options.claudeCodeVersion;
  }

  buildBody(req: CompletionRequest, oauth: boolean): Record<string, unknown> {
    const converted = toAnthropicMessages(req.messages, oauth);
    const systemTexts = [...(oauth ? [CLAUDE_CODE_SYSTEM_PREFIX] : []), ...(req.systemPrompt ? [req.systemPrompt] : []), ...converted.system];
    const system: Block[] = systemTexts.map((text) => ({ type: "text", text }));
    // Cache breakpoints: the stable prefix (system + tools) and the newest user turn.
    const lastSystem = system.at(-1);
    if (lastSystem) lastSystem.cache_control = CACHE;
    for (let i = converted.messages.length - 1; i >= 0; i--) {
      const msg = converted.messages[i]!;
      if (msg.role === "user") {
        const last = msg.content.at(-1);
        if (last) last.cache_control = CACHE;
        break;
      }
    }
    const tools = (req.tools ?? []).map((t) => ({
      name: wireToolName(t.name, oauth),
      description: t.description,
      input_schema: t.inputSchema,
    }));
    const lastTool = tools.at(-1) as Block | undefined;
    if (lastTool) lastTool.cache_control = CACHE;

    const body: Record<string, unknown> = {
      model: anthropicModelId(req.model),
      max_tokens: req.maxTokens ?? this.#defaultMaxTokens,
      stream: true,
      system,
      messages: converted.messages,
    };
    if (tools.length > 0) body.tools = tools;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.reasoningEffort) {
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: req.reasoningEffort };
    }
    return body;
  }

  async #open(req: CompletionRequest): Promise<{ res: Response; oauth: boolean }> {
    const messages = await fitAnthropicImages(req.messages);
    const prepared = messages === req.messages ? req : { ...req, messages };
    let cred = await this.#credentials.get();
    for (let attempt = 0; ; attempt++) {
      const oauth = cred.kind === "oauth";
      try {
        const res = await postJson(this.#fetch, this.id, `${this.#baseUrl}/v1/messages`, {
          ...anthropicHeaders(cred, this.#claudeCodeVersion), accept: "text/event-stream",
        }, this.buildBody(prepared, oauth), req.signal);
        return { res, oauth };
      } catch (error) {
        if (attempt === 0 && error instanceof ProviderHttpError && error.status === 401 && this.#credentials.refresh) {
          cred = await this.#credentials.refresh();
          continue;
        }
        throw error;
      }
    }
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const { res, oauth } = await this.#open(req);
    const toolNames = new Map((req.tools ?? []).map((t) => [wireToolName(t.name, oauth), t.name]));
    const decoder = new AnthropicStreamDecoder(this.id, toolNames);
    for await (const sse of readSse(res.body)) yield* decoder.handle(sse.data);
    yield* decoder.finish();
  }
}

type OpenBlock = { type: string; id?: string; name?: string; json: string; signature?: string };
type Num = Record<string, number | undefined>;

/** Turns Messages API SSE payloads into stream events. */
export class AnthropicStreamDecoder {
  readonly #provider: string;
  readonly #toolNames: Map<string, string>;
  readonly #blocks = new Map<number, OpenBlock>();
  readonly #usage: UsageStats = { inputTokens: 0, outputTokens: 0 };
  #finishReason = "";

  constructor(provider: string, toolNames: Map<string, string>) {
    this.#provider = provider;
    this.#toolNames = toolNames;
  }

  handle(raw: string): StreamEvent[] {
    const data = parseJsonObject(raw);
    switch (data.type) {
      case "message_stop":
        this.#finishReason ||= "stop";
        return [];
      case "message_start":
        this.#start(((data.message as Block | undefined)?.usage ?? {}) as Num);
        return [{ type: "request-accepted" }];
      case "content_block_start":
        return this.#blockStart(data.index as number, (data.content_block ?? {}) as Block);
      case "content_block_delta":
        return this.#delta(data.index as number, (data.delta ?? {}) as Record<string, string>);
      case "content_block_stop":
        return this.#blockStop(data.index as number);
      case "message_delta":
        this.#messageDelta((data.delta ?? {}) as Record<string, string | undefined>, (data.usage ?? {}) as Num);
        return [];
      case "error":
        throw this.#error((data.error ?? {}) as Record<string, string>, raw);
      default:
        return [];
    }
  }

  finish(): StreamEvent[] {
    return [
      { type: "usage", usage: this.#usage },
      { type: "done", finishReason: this.#finishReason },
    ];
  }

  #start(u: Num): void {
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    this.#usage.cacheReadTokens = cacheRead;
    this.#usage.cacheWriteTokens = cacheWrite;
    // Normalized like OpenAI: input counts every prompt token, cached or not.
    this.#usage.inputTokens = (u.input_tokens ?? 0) + cacheRead + cacheWrite;
    this.#usage.outputTokens = u.output_tokens ?? 0;
  }

  #blockStart(index: number, block: Block): StreamEvent[] {
    const type = String(block.type);
    const name = block.name as string | undefined;
    this.#blocks.set(index, { type, id: block.id as string | undefined, name, json: "" });
    if (type === "tool_use") return [{ type: "block-start", kind: "tool", name: this.#toolNames.get(name ?? "") ?? name }];
    if (type === "text") return [{ type: "block-start", kind: "text" }];
    return type.includes("thinking") ? [{ type: "block-start", kind: "thinking" }] : [];
  }

  #delta(index: number, delta: Record<string, string>): StreamEvent[] {
    const block = this.#blocks.get(index);
    if (delta.type === "text_delta") return delta.text ? [{ type: "text-delta", text: delta.text }] : [];
    if (delta.type === "thinking_delta") return delta.thinking ? [{ type: "reasoning-delta", text: delta.thinking }] : [];
    if (block && delta.type === "signature_delta") block.signature = (block.signature ?? "") + (delta.signature ?? "");
    if (block && delta.type === "input_json_delta") block.json += delta.partial_json ?? "";
    return [];
  }

  #blockStop(index: number): StreamEvent[] {
    const block = this.#blocks.get(index);
    const end: StreamEvent[] = block && (block.type === "tool_use" || block.type === "text" || block.type.includes("thinking")) ? [{ type: "block-end" }] : [];
    if (block?.type === "tool_use") {
      const name = block.name ?? "";
      return [...end, { type: "tool-call", call: { id: block.id ?? "", name: this.#toolNames.get(name) ?? name, arguments: parseJsonObject(block.json) } }];
    }
    if (block?.type === "thinking" && block.signature) return [...end, { type: "reasoning-signature", signature: block.signature }];
    return end;
  }

  #messageDelta(delta: Record<string, string | undefined>, u: Num): void {
    if (delta.stop_reason) this.#finishReason = delta.stop_reason;
    if (u.output_tokens !== undefined) this.#usage.outputTokens = u.output_tokens;
  }

  #error(err: Record<string, string>, raw: string): ProviderHttpError {
    const status = err.type === "overloaded_error" ? 529 : err.type === "rate_limit_error" ? 429 : 500;
    return new ProviderHttpError(this.#provider, status, err.message ?? raw);
  }
}
