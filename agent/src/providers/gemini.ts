/**
 * Google models two ways: the Gemini REST streaming API (API key), and the Antigravity CLI (`agy`)
 * driven in stream-json mode on the user's Google sign-in. agy owns its own auth; we never read its token.
 */
import { agyMedia } from "./agy-media.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CredentialSource } from "./anthropic.ts";
import { type FetchLike, PromptByteLimitError, ProviderHttpError, messageText, parseJsonObject, postJson, readSse } from "./http.ts";
import type { ChatMessage, CompletionRequest, ContentPart, ProviderClient, StreamEvent, ToolCall, ToolSchemaSpec, UsageStats } from "./types.ts";

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

type Json = Record<string, unknown>;

export type GeminiClientOptions = {
  id?: string;
  baseUrl?: string;
  credentials: CredentialSource;
  fetch?: FetchLike;
};

export function toGeminiContents(messages: ChatMessage[]): { system: string[]; contents: Json[] } {
  const system: string[] = [];
  const contents: Json[] = [];
  const names = new Map<string, string>();
  const push = (role: "user" | "model", parts: Json[]) => {
    if (parts.length === 0) return;
    const last = contents.at(-1);
    if (last?.role === role) (last.parts as Json[]).push(...parts);
    else contents.push({ role, parts });
  };
  for (const msg of messages) {
    if (msg.role === "system") {
      system.push(messageText(msg.content));
    } else if (msg.role === "user") {
      const parts =
        typeof msg.content === "string"
          ? [{ text: msg.content }]
          : msg.content.map((p) => (p.type === "text" ? { text: p.text } : { inlineData: { mimeType: p.mimeType, data: p.base64 } }));
      push("user", parts);
    } else if (msg.role === "assistant") {
      const parts: Json[] = [];
      const text = messageText(msg.content);
      if (text) parts.push({ text });
      for (const call of msg.toolCalls ?? []) {
        names.set(call.id, call.name);
        const part: Json = { functionCall: { name: call.name, args: call.arguments } };
        if (call.signature) part.thoughtSignature = call.signature;
        parts.push(part);
      }
      push("model", parts);
    } else {
      const name = msg.toolName ?? names.get(msg.toolCallId ?? "") ?? "tool";
      push("user", [{ functionResponse: { name, response: { content: messageText(msg.content) } } }]);
    }
  }
  return { system, contents };
}

export class GeminiClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike;

  constructor(options: GeminiClientOptions) {
    this.id = options.id ?? "gemini";
    this.#baseUrl = (options.baseUrl ?? GEMINI_BASE_URL).replace(/\/+$/, "");
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const cred = await this.#credentials.get();
    if (cred.kind !== "api-key") throw new Error("Gemini needs GEMINI_API_KEY");
    const converted = toGeminiContents(req.messages);
    const systemText = [req.systemPrompt ?? "", ...converted.system].filter(Boolean).join("\n\n");
    const generationConfig: Json = { thinkingConfig: { includeThoughts: true } };
    if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.reasoningEffort) (generationConfig.thinkingConfig as Json).thinkingLevel = req.reasoningEffort;
    const body: Json = { contents: converted.contents, generationConfig };
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
    if (req.tools?.length) {
      body.tools = [
        { functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) },
      ];
    }

    const model = req.model.replace(/^models\//, "");
    const url = `${this.#baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const res = await postJson(this.#fetch, this.id, url, { "x-goog-api-key": cred.apiKey }, body, req.signal);

    const decoder = new GeminiStreamDecoder(this.id);
    for await (const sse of readSse(res.body)) yield* decoder.handle(sse.data);
    yield* decoder.finish();
  }
}

/** streamGenerateContent chunks → stream events. Usage is cumulative, so the last chunk wins. */
class GeminiStreamDecoder {
  readonly #provider: string;
  #usage: UsageStats | null = null;
  #finishReason = "stop";
  #calls = 0;

  constructor(provider: string) {
    this.#provider = provider;
  }

  handle(raw: string): StreamEvent[] {
    const chunk = parseJsonObject(raw);
    if (chunk.error) {
      const err = chunk.error as Json;
      throw new ProviderHttpError(this.#provider, Number(err.code) || 500, String(err.message ?? raw));
    }
    if (chunk.usageMetadata) this.#usage = geminiUsage(chunk.usageMetadata as Json);
    const candidate = ((chunk.candidates as Json[] | undefined) ?? [])[0];
    if (!candidate) return [];
    const parts = ((candidate.content as Json | undefined)?.parts as Json[] | undefined) ?? [];
    const out = parts.flatMap((part) => this.#part(part));
    if (typeof candidate.finishReason === "string" && this.#calls === 0) this.#finishReason = candidate.finishReason.toLowerCase();
    return out;
  }

  #part(part: Json): StreamEvent[] {
    if (part.functionCall) {
      const fc = part.functionCall as Json;
      const call: ToolCall = {
        id: typeof fc.id === "string" && fc.id ? fc.id : `call_${this.#calls}`,
        name: String(fc.name ?? ""),
        arguments: (fc.args ?? {}) as Record<string, unknown>,
      };
      if (typeof part.thoughtSignature === "string") call.signature = part.thoughtSignature;
      this.#calls++;
      this.#finishReason = "tool_calls";
      return [{ type: "tool-call", call }];
    }
    if (typeof part.text !== "string" || !part.text) return [];
    return [part.thought ? { type: "reasoning-delta", text: part.text } : { type: "text-delta", text: part.text }];
  }

  finish(): StreamEvent[] {
    const out: StreamEvent[] = this.#usage ? [{ type: "usage", usage: this.#usage }] : [];
    out.push({ type: "done", finishReason: this.#finishReason });
    return out;
  }
}

function geminiUsage(u: Json): UsageStats {
  const thoughts = Number(u.thoughtsTokenCount ?? 0);
  return {
    inputTokens: Number(u.promptTokenCount ?? 0),
    outputTokens: Number(u.candidatesTokenCount ?? 0) + thoughts,
    cacheReadTokens: Number(u.cachedContentTokenCount ?? 0),
    reasoningTokens: thoughts,
  };
}

// ── Antigravity CLI ──────────────────────────────────────────────────────────────────────────

// The CLI has clipped flattened user prompts around 192 KB without returning an error.
const AGY_PROMPT_LIMIT_BYTES = 180_000;
const TOOL_OPEN = "<tool_call>";
const TOOL_CLOSE = "</tool_call>";

const AGY_PREAMBLE = [
  "You are being used strictly as an LLM inference backend for Nako Agent.",
  "You have no local execution tools in this mode. Never invoke native agent tools (run_command, write_to_file, view_file, ...).",
  "All tool executions are performed by Nako Agent. To call a tool, emit ONLY <tool_call>{...}</tool_call> blocks,",
  'each a JSON object {"id": "...", "type": "function", "function": {"name": "...", "arguments": "<JSON-encoded string>"}}.',
  "After emitting tool calls, stop. Never simulate tool results. If no tool is needed, answer normally.",
].join("\n");

function formatTools(tools: ToolSchemaSpec[]): string {
  return tools.map((t) => `- ${t.name}: ${t.description}\n  parameters: ${JSON.stringify(t.inputSchema)}`).join("\n");
}

/** Flattens the whole conversation into one prompt; agy keeps no state between our calls. */
export function formatAgyPrompt(req: CompletionRequest, images: Extract<ContentPart, { type: "image" }>[] = []): string {
  const sections = [AGY_PREAMBLE];
  if (req.tools?.length) sections.push(`Available tools:\n${formatTools(req.tools)}`);
  if (req.systemPrompt) sections.push(`System instructions:\n${req.systemPrompt}`);
  const transcript: string[] = [];
  const lastUser = req.messages.findLastIndex(msg => msg.role === "user");
  for (const [index, msg] of req.messages.entries()) {
    let content = msg.content;
    if (msg.role === "tool" && typeof content === "string" && content.startsWith('{"content":[')) {
      const parts = parseJsonObject(content).content;
      if (Array.isArray(parts) && parts.some(p => p?.type === "image") &&
          parts.every(p => p?.type === "text" && typeof p.text === "string" ||
            p?.type === "image" && typeof p.mimeType === "string" && typeof p.base64 === "string")) content = parts;
    }
    const media = typeof content === "string" ? [] : content.filter(p => p.type === "image");
    const refs = media.map(image => {
      if (index < lastUser) return "[Earlier image]";
      let position = images.findIndex(i => i.base64 === image.base64 && i.mimeType === image.mimeType);
      if (position < 0) position = images.push(image) - 1;
      return `[Attached image ${position + 1}]`;
    });
    const text = [messageText(content), ...refs].filter(Boolean).join("\n");
    if (msg.role === "system") transcript.push(`System:\n${text}`);
    else if (msg.role === "user") transcript.push(`User:\n${text}`);
    else if (msg.role === "tool") transcript.push(`Tool Result (${msg.toolCallId ?? "tool"}):\n${text}`);
    else {
      const calls = (msg.toolCalls ?? []).map(
        (c) => `Called ${c.name} (${c.id}) with ${JSON.stringify(c.arguments)}`,
      );
      transcript.push(`Assistant:\n${[text.split(/(?:^|\n)\s*Tool Result \(/, 1)[0], ...calls].filter(Boolean).join("\n")}`);
    }
  }
  sections.push(`Conversation:\n${transcript.join("\n\n")}`, "Continue as the Assistant.");
  return sections.join("\n\n");
}

function parseToolBlock(block: string): ToolCall | null {
  const obj = parseJsonObject(block.slice(TOOL_OPEN.length, -TOOL_CLOSE.length).trim());
  const fn = (obj.function ?? obj) as Json;
  const name = typeof fn.name === "string" ? fn.name : "";
  if (!name) return null;
  const args = typeof fn.arguments === "string" ? parseJsonObject(fn.arguments) : ((fn.arguments ?? {}) as Record<string, unknown>);
  return { id: `agy_${crypto.randomUUID()}`, name, arguments: args };
}

/** Splits streamed text into plain text and <tool_call> blocks, holding back a possible partial tag. */
class ToolTagSplitter {
  #buffer = "";
  #calls = 0;
  #finished = false;
  #atLineStart = true;

  push(text: string): Array<StreamEvent> {
    if (this.#finished) return [];
    this.#buffer += text;
    const out: StreamEvent[] = [];
    for (;;) {
      // A turn may request several tools, but only the executor can speak after them.
      if (this.#calls) {
        this.#buffer = this.#buffer.trimStart();
        if (TOOL_OPEN.startsWith(this.#buffer)) return out;
        if (!this.#buffer.startsWith(TOOL_OPEN)) {
          this.#finished = true;
          this.#buffer = "";
          return out;
        }
      }
      const open = this.#buffer.indexOf(TOOL_OPEN);
      const beforeCall = open < 0 ? this.#buffer : this.#buffer.slice(0, open);
      const prefix = this.#atLineStart ? "" : "x";
      if (/(?:^|\n)[ \t]*Tool Result \(/.test(prefix + beforeCall)) {
        throw new Error("Antigravity replayed a tool result instead of producing a new response");
      }
      if (open === -1) {
        let keep = 0;
        for (let k = Math.min(TOOL_OPEN.length - 1, this.#buffer.length); k > 0; k--) {
          if (TOOL_OPEN.startsWith(this.#buffer.slice(-k))) {
            keep = k;
            break;
          }
        }
        const lastLine = (prefix + this.#buffer).split("\n").at(-1) ?? "";
        if (lastLine.trimStart() && "Tool Result (".startsWith(lastLine.trimStart())) {
          keep = Math.max(keep, Math.min(this.#buffer.length, lastLine.length));
        }
        const safe = this.#buffer.slice(0, this.#buffer.length - keep);
        if (safe) this.#atLineStart = safe.endsWith("\n");
        if (safe) out.push({ type: "text-delta", text: safe });
        this.#buffer = this.#buffer.slice(safe.length);
        return out;
      }
      if (open > 0) out.push({ type: "text-delta", text: this.#buffer.slice(0, open) });
      const close = this.#buffer.indexOf(TOOL_CLOSE, open);
      if (close === -1) {
        this.#buffer = this.#buffer.slice(open);
        return out;
      }
      const call = parseToolBlock(this.#buffer.slice(open, close + TOOL_CLOSE.length));
      if (call) {
        this.#calls++;
        out.push({ type: "tool-call", call });
      }
      this.#buffer = this.#buffer.slice(close + TOOL_CLOSE.length);
    }
  }

  flush(): StreamEvent[] {
    const rest = this.#buffer;
    this.#buffer = "";
    return rest && !this.#calls ? [{ type: "text-delta", text: rest }] : [];
  }

  get calls(): number {
    return this.#calls;
  }
}

export type AntigravityClientOptions = {
  id?: string;
  /** Path to `agy` (or a compatible stream-json emitter). */
  command: string;
  /** Extra argv before our flags (tests point this at a script). */
  args?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

class AgyNativeToolError extends Error {
  constructor(readonly toolName: string) {
    super(`Antigravity tried to invoke ${toolName || "a tool"} through its CLI. Nako stopped that attempt.`);
  }
}

export class AntigravityClient implements ProviderClient {
  readonly id: string;
  readonly #command: string;
  readonly #args: string[];
  readonly #env: Record<string, string | undefined>;

  readonly #timeoutMs: number;

  constructor(options: AntigravityClientOptions) {
    this.id = options.id ?? "antigravity";
    this.#command = options.command;
    this.#timeoutMs = options.timeoutMs ?? 180_000;
    this.#args = options.args ?? [];
    this.#env = options.env ?? process.env;
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const images: Extract<ContentPart, { type: "image" }>[] = [];
    const prompt = formatAgyPrompt(req, images);
    const deadline = AbortSignal.timeout(this.#timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;
    const bounded = { ...req, signal };
    let sentOutput = false;
    try {
      for await (const event of this.#run(bounded, prompt, images)) {
        if (event.type === "text-delta" || event.type === "tool-call") sentOutput = true;
        yield event;
      }
    } catch (error) {
      req.signal?.throwIfAborted();
      if (deadline.aborted) throw new Error(`Antigravity response exceeded ${this.#timeoutMs / 1000} seconds`, { cause: error });
      if (!(error instanceof AgyNativeToolError) || sentOutput || !req.tools?.some(t => t.name === error.toolName)) throw error;
      // Ask again in a fresh process. Only Nako's normal tool-call events reach the executor.
      const reminder = "Return your next Nako tool request as literal <tool_call> JSON </tool_call> text. " +
        "The CLI cannot dispatch the tools listed in this conversation. Use the text format above.";
      yield* this.#run(bounded, prompt + "\n\n" + reminder, images);
    }
  }

  async *#run(req: CompletionRequest & { signal: AbortSignal }, prompt: string, images: Extract<ContentPart, { type: "image" }>[]): AsyncIterable<StreamEvent> {
    req.signal.throwIfAborted();
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > AGY_PROMPT_LIMIT_BYTES) throw new PromptByteLimitError(this.id, AGY_PROMPT_LIMIT_BYTES, bytes);
    // An empty scratch workspace: agy's native tools have nothing of the user's to touch.
    const workspace = mkdtempSync(join(tmpdir(), "nako-agy-"));
    if (images.length) {
      try {
        const decoder = new AgyEventDecoder(() => {});
        for await (const frame of agyMedia([this.#command, ...this.#args], workspace, this.#env, req.model, prompt, images, req.signal)) {
          yield* decoder.handle(JSON.stringify(frame));
        }
        yield* decoder.finish();
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
      return;
    }
    const argv = [
      this.#command,
      ...this.#args,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
    ];
    if (req.model) argv.push("--model", req.model);
    if (req.reasoningEffort && !/-(low|medium|high|xhigh)$/.test(req.model)) argv.push("--effort", req.reasoningEffort);
    const proc = Bun.spawn(argv, { cwd: workspace, env: this.#env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const onAbort = () => proc.kill();
    req.signal.addEventListener("abort", onAbort, { once: true });

    try {
      proc.stdin.write(`${JSON.stringify({ event: "user", message: { content: prompt } })}\n`);
      await proc.stdin.end();

      // agy tried a native tool: never let it run on the host, stop the process.
      const decoder = new AgyEventDecoder(() => proc.kill());
      const textDecoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        buffer += textDecoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) yield* decoder.handle(line.trim());
      }
      yield* decoder.handle(buffer.trim());
      await proc.exited;
      if (req.signal.aborted) throw req.signal.reason ?? new DOMException("Aborted", "AbortError");
      if (decoder.nativeToolError) throw decoder.nativeToolError;
      const failure = decoder.failure();
      if (failure !== null) {
        const stderr = (await new Response(proc.stderr).text()).slice(-500);
        const message = failure || stderr || `agy exited with code ${proc.exitCode}`;
        throw new ProviderHttpError(this.id, /RESOURCE_EXHAUSTED|429/.test(message) ? 429 : 500, message);
      }
      yield* decoder.finish();
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      if (proc.exitCode === null) proc.kill();
      rmSync(workspace, { recursive: true, force: true });
    }
  }
}

/** agy stream-json NDJSON lines → stream events. */
class AgyEventDecoder {
  readonly #splitter = new ToolTagSplitter();
  readonly #onNativeTool: () => void;
  nativeToolError: AgyNativeToolError | undefined;
  #usage: UsageStats | null = null;
  #result: Json | null = null;
  #sawText = false;

  constructor(onNativeTool: () => void) {
    this.#onNativeTool = onNativeTool;
  }

  handle(line: string): StreamEvent[] {
    if (this.nativeToolError || !line.startsWith("{")) return [];
    const event = parseJsonObject(line);
    if (event.event === "step_update") return this.#step((event.step_update ?? {}) as Json);
    if (event.event === "result") return this.#final((event.result ?? {}) as Json);
    return [];
  }

  #step(step: Json): StreamEvent[] {
    if (step.step_type === "tool") {
      const name = step.tool_name ?? (step.tool_info as Json | undefined)?.name;
      this.nativeToolError = new AgyNativeToolError(typeof name === "string" ? name : "");
      this.#onNativeTool();
      return [];
    }
    if (step.usage) this.#usage = agyUsage(step.usage as Json);
    const out: StreamEvent[] = [];
    if (typeof step.thinking_delta === "string" && step.thinking_delta) out.push({ type: "reasoning-delta", text: step.thinking_delta });
    if (typeof step.text_delta === "string" && step.text_delta) {
      this.#sawText = true;
      out.push(...this.#splitter.push(step.text_delta));
    }
    return out;
  }

  #final(result: Json): StreamEvent[] {
    this.#result = result;
    if (result.usage) this.#usage = agyUsage(result.usage as Json);
    // A reply that never streamed as deltas arrives whole in the result.
    if (!this.#sawText && typeof result.response === "string" && result.response) return this.#splitter.push(result.response);
    return [];
  }

  /** null on success, else the error message ("" when agy gave none). */
  failure(): string | null {
    const result = this.#result;
    if (!result) return "";
    if (result.error) return String(result.error);
    if (result.status && result.status !== "SUCCESS") return String(result.status);
    return null;
  }

  finish(): StreamEvent[] {
    const out = this.#splitter.flush();
    if (this.#usage) out.push({ type: "usage", usage: this.#usage });
    out.push({ type: "done", finishReason: this.#splitter.calls > 0 ? "tool_calls" : "stop" });
    return out;
  }
}

function agyUsage(u: Json): UsageStats {
  return {
    inputTokens: Number(u.input_tokens ?? 0),
    outputTokens: Number(u.output_tokens ?? 0),
    cacheReadTokens: Number(u.cached_tokens ?? u.cache_read_tokens ?? 0),
    reasoningTokens: Number(u.thinking_tokens ?? u.reasoning_tokens ?? 0),
  };
}

/** `agy models` → exact ids and names, or [] when the CLI is missing or signed out. */
export async function listAgyModels(command: string, timeoutMs = 20_000): Promise<Array<{ id: string; name: string }>> {
  const proc = Bun.spawn([command, "models"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const text = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return [];
    return text
      .split("\n")
      .map((line) => line.split("\t"))
      .filter((cols) => cols.length >= 2 && cols[0]!.trim() && !cols[0]!.includes(" "))
      .map((cols) => ({ id: cols[0]!.trim(), name: cols[1]!.trim() }));
  } finally {
    clearTimeout(timer);
  }
}
