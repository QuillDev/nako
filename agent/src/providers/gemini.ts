/**
 * Google models two ways: the Gemini REST streaming API (API key), and the Antigravity CLI (`agy`)
 * driven through ACP on the user's Google sign-in. agy owns its own auth; we never read its token.
 */
import { type AcpPromptPart, AgySession, type AgySessionOptions } from "./agy-acp.ts";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { span } from "../trace.ts";
import type { CredentialSource } from "./anthropic.ts";
import { type FetchLike, PromptByteLimitError, ProviderHttpError, messageText, parseJsonObject, postJson, readSse } from "./http.ts";
import type { AgentToolHost, ChatMessage, CompletionRequest, ContentPart, ProviderClient, StreamEvent, ToolCall, UsageStats } from "./types.ts";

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
      // A functionResponse carries JSON, so an image result follows it as its own inline part.
      const parts: Json[] = [{ functionResponse: { name, response: { content: messageText(msg.content) } } }];
      if (typeof msg.content !== "string") {
        for (const part of msg.content) {
          if (part.type === "image") parts.push({ inlineData: { mimeType: part.mimeType, data: part.base64 } });
        }
      }
      push("user", parts);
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
// A warm agy process holds ~300 MB, so keep few and let idle ones go.
const AGY_WARM_LIMIT = 6;
const AGY_IDLE_MS = 15 * 60_000;

type Image = Extract<ContentPart, { type: "image" }>;

/**
 * Flattens messages into prompt text. `images` carries the numbering of images agy already has,
 * so a later prompt in the same conversation keeps referring to them by the same number.
 */
function formatAgyPrompt(messages: ChatMessage[], images: Image[] = []): AcpPromptPart[] {
  const transcript: AcpPromptPart[] = [];
  for (const msg of messages) {
    let content = msg.content;
    if (msg.role === "tool" && typeof content === "string" && content.startsWith('{"content":[')) {
      const parts = parseJsonObject(content).content;
      if (Array.isArray(parts) && parts.some(p => p?.type === "image") &&
          parts.every(p => p?.type === "text" && typeof p.text === "string" ||
            p?.type === "image" && typeof p.mimeType === "string" && typeof p.base64 === "string")) content = parts;
    }
    const media = typeof content === "string" ? [] : content.filter(p => p.type === "image");
    const firstNewImage = images.length;
    const refs = media.map(image => {
      let position = images.findIndex(i => i.base64 === image.base64 && i.mimeType === image.mimeType);
      if (position < 0) position = images.push(image) - 1;
      return `[Attached image ${position + 1}]`;
    });
    const text = [messageText(content), ...refs].filter(Boolean).join("\n");
    let entry: string;
    if (msg.role === "system") entry = `System:\n${text}`;
    else if (msg.role === "user") entry = `User:\n${text}`;
    else if (msg.role === "tool") entry = `Tool Result (${msg.toolCallId ?? "tool"}):\n${text}`;
    else {
      const calls = (msg.toolCalls ?? []).map(c => `Called ${c.name} (${c.id}) with ${JSON.stringify(c.arguments)}`);
      entry = `Assistant:\n${[text.split(/(?:^|\n)\s*Tool Result \(/, 1)[0], ...calls].filter(Boolean).join("\n")}`;
    }
    transcript.push({ type: "text", text: transcript.length ? "\n\n" + entry : entry });
    for (const image of images.slice(firstNewImage)) {
      transcript.push({ type: "image", mimeType: image.mimeType, data: image.base64 });
    }
  }
  return transcript;
}

function fingerprint(msg: ChatMessage): string {
  return createHash("sha256")
    .update(JSON.stringify([msg.role, msg.content, msg.toolCallId ?? null, (msg.toolCalls ?? []).map(c => [c.id, c.name, c.arguments])]))
    .digest("hex");
}

/** A chat's agy conversation: what it was opened with, and what it has already seen. */
type WarmSession = {
  key: string;
  session: AgySession;
  /** Fingerprints of the messages agy holds, in order. */
  seen: string[];
  images: Image[];
  /** Rows agy wrote itself during its last turn; Nako stores them, but agy needs no copy. */
  ownCalls: Set<string>;
  ownAnswer: string;
  busy: boolean;
  idle?: ReturnType<typeof setTimeout>;
};

/** The messages agy hasn't seen yet, without the ones it wrote itself; null when the history diverged. */
function unseen(warm: WarmSession, messages: ChatMessage[], prints: string[]): ChatMessage[] | null {
  if (prints.length <= warm.seen.length || warm.seen.some((print, i) => prints[i] !== print)) return null;
  return messages.slice(warm.seen.length).filter(msg => {
    if (msg.role === "tool") return !warm.ownCalls.has(msg.toolCallId ?? "");
    if (msg.role !== "assistant") return true;
    if (msg.toolCalls?.length) return !msg.toolCalls.every(call => warm.ownCalls.has(call.id));
    return messageText(msg.content) !== warm.ownAnswer;
  });
}

export type AntigravityClientOptions = {
  id?: string;
  profileHome?: string;
  /** Path to the Antigravity ACP executable. */
  command: string;
  /** Extra argv before our flags (tests point this at a script). */
  args?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

export class AntigravityClient implements ProviderClient {
  readonly id: string;
  readonly #command: string;
  readonly #args: string[];
  readonly #env: Record<string, string | undefined>;

  readonly #timeoutMs: number;
  readonly #profileHome?: string;
  /** Live conversations by chat, least recently used first. */
  readonly #warm = new Map<string, WarmSession>();
  #closed = false;

  constructor(options: AntigravityClientOptions) {
    this.id = options.id ?? "antigravity";
    this.#command = options.command;
    this.#profileHome = options.profileHome;
    this.#timeoutMs = options.timeoutMs ?? 180_000;
    this.#args = options.args ?? [];
    this.#env = options.env ?? process.env;
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const host = req.agentHost;
    if (req.tools?.length && !host) throw new Error("Antigravity tools require an MCP executor");
    const instructions = agyInstructions(req);
    const cwd = this.#workspace(req);
    const options = { command: [this.#command, ...this.#args], env: this.#env, model: req.model, systemPrompt: instructions,
      tools: host?.tools ?? [], timeoutMs: this.#timeoutMs, signal: req.signal };
    const current = req.sessionId ? this.#warm.get(req.sessionId) : undefined;
    // Without a chat there is nothing to keep warm; a second request while the chat's turn runs is answered on its own.
    if (!cwd || !req.sessionId || current?.busy || this.#closed) {
      yield* this.#once(req.messages, host, { ...options, cwd });
      return;
    }
    const key = sessionKey(req, instructions, cwd);
    const prints = req.messages.map(fingerprint);
    const reusable = current && current.key === key && current.session.alive ? unseen(current, req.messages, prints) : null;
    if (current && reusable?.length) {
      yield* this.#continue(req.sessionId, current, reusable, prints, host, req.signal);
      return;
    }
    if (current) this.#drop(req.sessionId, current);
    checkPromptBytes(this.id, formatAgyPrompt(req.messages), instructions);
    const session = await span("agy open session", () => AgySession.open({ ...options, cwd }));
    const fresh: WarmSession = { key, session, seen: [], images: [], ownCalls: new Set(), ownAnswer: "", busy: false };
    yield* this.#continue(req.sessionId, fresh, req.messages, prints, host, req.signal);
  }

  #workspace(req: CompletionRequest): string | undefined {
    if (req.agentHost?.nativeTools) return req.agentHost.cwd;
    if (!this.#profileHome || !req.sessionId) return undefined;
    const cwd = join(this.#profileHome, "cache", "agy-workspaces", createHash("sha256").update(req.sessionId).digest("hex"));
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    return cwd;
  }

  /** Sends the messages agy hasn't seen and keeps the conversation for the chat's next request. */
  async *#continue(sessionId: string, warm: WarmSession, delta: ChatMessage[], prints: string[],
    host: AgentToolHost | undefined, signal: AbortSignal | undefined): AsyncGenerator<StreamEvent> {
    this.#warm.delete(sessionId);
    this.#warm.set(sessionId, warm);
    this.#evict();
    const images = [...warm.images];
    const prompt = formatAgyPrompt(delta, images);
    if (warm.seen.length) checkPromptBytes(this.id, prompt, "");
    clearTimeout(warm.idle);
    warm.busy = true;
    const ownCalls = new Set<string>();
    let answer = "";
    let finished = false;
    try {
      for await (const event of warm.session.prompt(prompt, host, signal, this.#timeoutMs)) {
        if (event.type === "provider-tool-start") { ownCalls.add(event.call.id); answer = ""; }
        if (event.type === "text-delta") answer += event.text;
        if (event.type === "done") finished = true;
        yield event;
      }
    } finally {
      warm.busy = false;
      if (!this.#closed && finished && warm.session.alive) {
        Object.assign(warm, { seen: prints, images, ownCalls, ownAnswer: answer });
        warm.idle = setTimeout(() => this.#drop(sessionId, warm), AGY_IDLE_MS);
        warm.idle.unref?.();
      } else {
        this.#drop(sessionId, warm);
      }
    }
  }

  /** A conversation used for one request only, for callers with no chat to keep it for. */
  async *#once(messages: ChatMessage[], host: AgentToolHost | undefined, options: Omit<AgySessionOptions, "cwd"> & { cwd?: string }): AsyncGenerator<StreamEvent> {
    const prompt = formatAgyPrompt(messages);
    checkPromptBytes(this.id, prompt, options.systemPrompt ?? "");
    const scratch = options.cwd ? undefined : mkdtempSync(join(tmpdir(), "nako-agy-"));
    const session = await span("agy open session", () => AgySession.open({ ...options, cwd: options.cwd ?? scratch! }));
    try {
      yield* session.prompt(prompt, host, options.signal, options.timeoutMs);
    } finally {
      await session.close();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }

  #drop(sessionId: string, warm: WarmSession): void {
    clearTimeout(warm.idle);
    if (this.#warm.get(sessionId) === warm) this.#warm.delete(sessionId);
    void warm.session.close();
  }

  #evict(): void {
    for (const [sessionId, warm] of this.#warm) {
      if (this.#warm.size <= AGY_WARM_LIMIT) return;
      if (!warm.busy) this.#drop(sessionId, warm);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const sessions = [...this.#warm.values()];
    this.#warm.clear();
    for (const warm of sessions) clearTimeout(warm.idle);
    await Promise.allSettled(sessions.map((warm) => warm.session.close()));
  }
}

function agyInstructions(req: CompletionRequest): string {
  return [req.systemPrompt, req.agentHost?.nativeTools
    ? "Use your built-in tools for workspace operations and the nako MCP server for Nako capabilities."
    : "Use only the tools supplied by the nako MCP server for this turn. If none are supplied, answer directly."].filter(Boolean).join("\n");
}

/** Anything agy fixes when a conversation opens must match, or the chat starts a new one. */
function sessionKey(req: CompletionRequest, instructions: string, cwd: string): string {
  const host = req.agentHost;
  return createHash("sha256").update(JSON.stringify([req.model, instructions, cwd, !!host?.nativeTools,
    (host?.tools ?? []).map(tool => tool.name).toSorted()])).digest("hex");
}

function checkPromptBytes(id: string, prompt: AcpPromptPart[], instructions: string): void {
  const bytes = prompt.reduce((n, part) => n + (part.type === "text" ? Buffer.byteLength(part.text) : 0), Buffer.byteLength(instructions));
  if (bytes > AGY_PROMPT_LIMIT_BYTES) throw new PromptByteLimitError(id, AGY_PROMPT_LIMIT_BYTES, bytes);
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
