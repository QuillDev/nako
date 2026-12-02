import { join } from "node:path";
import { isContextOverflow, PromptByteLimitError } from "../providers/http.ts";
/** The streaming agent turn: provider rounds, parallel tool execution, steering, cancellation, usage. */
import { type Failure, failureOf, failureOfText } from "../tools/failure.ts";
import { callDetail, exitCodeOf } from "../tools/call-detail.ts";
import { waitingOn } from "../tools/waiting.ts";
import { isContentResult } from "../tools/registry.ts";
import { headTail } from "../tools/shared.ts";
import type { MessageSender, SessionStore } from "../db/sessions.ts";
import { contextWindowFor, type ModelRoute, streamWithFallback } from "../providers/registry.ts";
import type { AgentToolHost, ChatMessage, StreamEvent, ToolCall, ToolContext, ToolSchemaSpec, UsageStats } from "../providers/types.ts";
import { compactIfNeeded, hydrateUserImages, rowToMessage, splitHistory, summaryMessages } from "./compaction.ts";
import { annotate, endedSpan, setRound, span, startSpan } from "../trace.ts";

export interface ToolExecutor {
  execute(call: ToolCall, ctx: ToolContext): Promise<unknown>;
}

export type QueuedSteer = { id?: string; content: string; promptImages: string | null; timestamp: number; sender?: MessageSender };

/** User messages typed while a turn runs; drained between tool rounds. */
export class SteeringQueue {
  #items: QueuedSteer[] = [];
  #receiver?: (text: string, promptImages: string | null, id?: string, timestamp?: number, sender?: MessageSender) => void;

  forward(receiver: (text: string, promptImages: string | null, id?: string, timestamp?: number, sender?: MessageSender) => void): void {
    this.#receiver = receiver;
    for (const item of this.drain()) receiver(item.content, item.promptImages, item.id, item.timestamp, item.sender);
  }

  push(text: string, promptImages: string | null = null, id?: string, timestamp = Date.now() / 1000, sender?: MessageSender): void {
    if (!text.trim()) return;
    if (this.#receiver) this.#receiver(text, promptImages, id, timestamp, sender);
    else this.#items.push({ id, content: text, promptImages, timestamp, sender });
  }

  drain(): QueuedSteer[] {
    const out = this.#items;
    this.#items = [];
    return out;
  }

  get size(): number {
    return this.#items.length;
  }
}

export type ToolOutcome = { content: string; isError: boolean; durationMs: number; failure?: Failure; exitCode?: number };

export type TurnStatus = "completed" | "interrupted" | "paused" | "max-turns" | "repeated-errors" | "error";

/** The abort reason when Nako is restarting, so a stopped tool says why. */
export class RestartInterrupt extends Error {
  constructor() {
    super("Nako restarted before this finished");
  }
}

export type TurnResult = {
  status: TurnStatus;
  /** Final assistant text of the last round. */
  text: string;
  rounds: number;
  usage: UsageStats;
  route?: { provider: string; model: string };
  error?: string;
};

export type TurnCallbacks = {
  onTextDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolEnd?: (call: ToolCall, outcome: ToolOutcome) => void;
  onSteer?: (text: string, id?: string, rowId?: number) => void;
  onFallback?: (from: ModelRoute, error: unknown) => void;
  onCompaction?: (summary: string) => void;
  onTurnComplete?: (result: TurnResult) => void;
};

export type RunTurnOptions = {
  store: SessionStore;
  sessionId: string;
  routes: ModelRoute[];
  systemPrompt: string;
  presetInstructions?: string;
  /** Appended to the session before the first round; omit to continue from stored history. */
  userMessage?: string;
  tools?: ToolSchemaSpec[];
  agentHost?: AgentToolHost;
  executor?: ToolExecutor;
  toolContext: Omit<ToolContext, "sessionId" | "signal">;
  steering?: SteeringQueue;
  signal?: AbortSignal;
  /** True once the turn should stop before its next provider call; the transcript is left ready to continue. */
  shouldPause?: () => boolean;
  /** Provider calls allowed in one turn. */
  maxTurns?: number;
  /** Consecutive rounds failing with identical tool errors before giving up. */
  maxRepeatedErrors?: number;
  maxTokens?: number;
  reasoningEffort?: string;
  serviceTier?: string;
  compaction?: false | { contextWindow?: number; thresholdRatio?: number; keepRatio?: number };
  callbacks?: TurnCallbacks;
};

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof DOMException && error.name === "AbortError");
}

/** Text results past this size are cut to head and tail before they are saved and replayed every turn. */
const MAX_TOOL_RESULT_CHARS = 100_000;

/** Image data nested anywhere but a top-level content result would be replayed as text. */
function withoutImageData(key: string, value: unknown): unknown {
  return key === "base64" && typeof value === "string" && value.length > 1_000 ? "[image data omitted]" : value;
}

export function capToolResult(text: string): string {
  return headTail(text, MAX_TOOL_RESULT_CHARS).text;
}

function stringifyResult(value: unknown): string {
  if (value === undefined) return "";
  if (isContentResult(value)) {
    return JSON.stringify({ content: value.content.map((p) => (p.type === "text" ? { ...p, text: capToolResult(p.text) } : p)) });
  }
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, withoutImageData);
  } catch {
    text = String(value);
  }
  return capToolResult(text);
}

function messageChars(m: ChatMessage): number {
  const content = typeof m.content === "string" ? m.content.length : m.content.reduce((n, p) => n + (p.type === "text" ? p.text.length : p.base64.length), 0);
  return content + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0) + (m.reasoning?.length ?? 0);
}

function addUsage(total: UsageStats, u: UsageStats): void {
  total.inputTokens += u.inputTokens;
  total.outputTokens += u.outputTokens;
  total.cacheReadTokens = (total.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0);
  total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  total.reasoningTokens = (total.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0);
}

type ToolResult = { content: string; isError: boolean; failure?: Failure; exitCode?: number };

function failed(kind: Failure["kind"], content: string): ToolResult {
  return { content, isError: true, failure: { kind, reason: content.slice(0, 160) } };
}

/** What a trace keeps about a failed call. */
function failureAttrs(failure: Failure | undefined): { errorKind?: string; error?: string } {
  return failure ? { errorKind: failure.kind, error: failure.reason } : {};
}

async function executeSafely(executor: ToolExecutor, call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  try {
    const value = await executor.execute(call, ctx);
    const failure = failureOf(call.name, value);
    const exitCode = exitCodeOf(value);
    return { content: stringifyResult(value), isError: failure !== null, ...(failure ? { failure } : {}), ...(exitCode === undefined ? {} : { exitCode }) };
  } catch (error) {
    return failed("tool", `Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Runs one call; an abort resolves it at once as interrupted so the turn can stop without waiting. */
async function runTool(executor: ToolExecutor | undefined, call: ToolCall, ctx: ToolContext, signal: AbortSignal | undefined): Promise<ToolOutcome> {
  const started = performance.now();
  const done = (r: ToolResult): ToolOutcome => ({ ...r, durationMs: performance.now() - started });
  if (!executor) return done(failed("tool", `Error: no tool executor is configured for "${call.name}"`));
  if (signal?.aborted) return done(failed("interrupted", "Error: interrupted before the tool ran"));
  const { promise: aborted, resolve } = Promise.withResolvers<ToolResult>();
  const onAbort = () => {
    const why = signal?.reason instanceof RestartInterrupt ? "stopped because Nako restarted before it finished" : "interrupted by the user";
    resolve(failed("interrupted", `Error: ${why}`));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return done(await Promise.race([executeSafely(executor, call, ctx), aborted]));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

const BLOCK_SPAN = { thinking: "model thinking", text: "model text", tool: "model tool call" } as const;

type TimingEvent = Extract<StreamEvent, { type: "request-accepted" | "block-start" | "block-end" }>;

/** Finer than first token: when the provider answered at all, then each part of the reply as it was written. */
class ReplyTiming {
  readonly #firstByte = startSpan("model first byte");
  #block: (() => void) | undefined;

  /** True when the event only marked timing and carries nothing for the turn. */
  saw(event: StreamEvent): event is TimingEvent {
    if (event.type === "request-accepted") {
      this.#firstByte();
      return true;
    }
    if (event.type !== "block-start" && event.type !== "block-end") return false;
    this.end();
    if (event.type === "block-start") this.#block = startSpan(BLOCK_SPAN[event.kind], event.name ? { tool: event.name } : undefined);
    return true;
  }

  end(): void {
    this.#block?.();
    this.#block = undefined;
  }
}

class ProviderTurnPaused extends Error {}

type RoundOutput = {
  text: string;
  reasoning: string;
  signature: string;
  finishReason: string;
  calls: ToolCall[];
};

class TurnRunner {
  readonly #opts: RunTurnOptions;
  readonly #callbacks: TurnCallbacks;
  readonly #usage: UsageStats = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  #rounds = 0;
  #lastText = "";
  #lastRoute: ModelRoute | undefined;
  #errorKey = "";
  #errorCount = 0;
  #error: string | undefined;
  /** The round being streamed, kept so an abort can persist what arrived. */
  #partial: RoundOutput | null = null;
  #providerRanTool = false;
  /** Prompt size the model reported for the last round, when that round was a single model call. */
  #measuredTokens = 0;
  readonly #toolPreambles = new Map<string, string>();

  constructor(opts: RunTurnOptions) {
    this.#opts = opts;
    this.#callbacks = opts.callbacks ?? {};
  }

  async run(): Promise<TurnResult> {
    const { store, sessionId } = this.#opts;
    if (this.#opts.userMessage !== undefined) {
      await store.appendMessage({ sessionId, role: "user", content: this.#opts.userMessage });
    }
    const maxTurns = this.#opts.maxTurns ?? 60;
    while (this.#rounds < maxTurns) {
      const status = await this.#round();
      if (status) return this.#finish(status);
    }
    return this.#finish("max-turns");
  }

  /** One provider call plus its tools. Returns a final status, or null to keep going. */
  async #round(): Promise<TurnStatus | null> {
    const signal = this.#opts.signal;
    if (this.#opts.shouldPause?.()) {
      await this.#injectSteering();
      return "paused";
    }
    if (signal?.aborted) return "interrupted";
    await this.#compact();
    if (signal?.aborted) return "interrupted";
    this.#rounds++;
    let output: RoundOutput;
    try {
      output = await this.#streamWithContextRecovery();
    } catch (error) {
      if (error instanceof ProviderTurnPaused) {
        await this.#injectSteering();
        return "paused";
      }
      return this.#streamFailed(error);
    }
    this.#lastText = output.text;
    await this.#opts.store.appendMessage({
      sessionId: this.#opts.sessionId,
      role: "assistant",
      content: output.text,
      toolCalls: output.calls.length > 0 ? JSON.stringify(output.calls) : null,
      reasoning: output.reasoning || null,
      reasoningSignature: output.signature || null,
      finishReason: output.finishReason,
    });

    if (output.calls.length === 0) {
      if (signal?.aborted) return "interrupted";
      return (await this.#injectSteering()) ? null : "completed";
    }
    const outcomes = await this.#runTools(output.calls);
    if (signal?.aborted) return "interrupted";
    if (this.#repeatedErrors(output.calls, outcomes)) return "repeated-errors";
    await this.#injectSteering();
    return null;
  }

  /** True only when history was reduced. Never retry the same rejected request unchanged. */
  async #compact(force = false, byteLimit?: number): Promise<boolean> {
    const { compaction, routes } = this.#opts;
    if (compaction === false || !routes[0]) return false;
    const settings = compaction ?? {};
    const modelWindow = settings.contextWindow ?? Math.min(...routes.map(route => contextWindowFor(route.model)));
    try {
      const result = await span("check compaction", () => compactIfNeeded({
        store: this.#opts.store,
        sessionId: this.#opts.sessionId,
        routes,
        systemPrompt: this.#opts.systemPrompt,
        contextWindow: byteLimit === undefined ? modelWindow : Math.min(modelWindow, Math.floor(byteLimit / 4)),
        force,
        measuredTokens: this.#measuredTokens,
        thresholdRatio: settings.thresholdRatio,
        // On a byte-limit rejection, keep the latest user input intact and summarize prior work.
        keepRatio: byteLimit === undefined ? settings.keepRatio : 0,
        signal: this.#opts.signal,
      }));
      if (result.compacted) {
        this.#measuredTokens = 0;
        endedSpan("compacted", 0, { tokensBefore: result.tokensBefore, forced: force });
        this.#callbacks.onCompaction?.(result.summary ?? "");
      }
      if (result.usage) addUsage(this.#usage, result.usage);
      return result.compacted;
    } catch {
      return false;
    }
  }

  async #history(): Promise<{ system: string; messages: ChatMessage[] }> {
    const rows = await this.#opts.store.getMessages(this.#opts.sessionId, { activeOnly: true });
    const { summaries, conversation } = splitHistory(rows);
    // A pre-upgrade pending upload has only its saved path. Snapshot it once when first sent.
    const latest = conversation.findLast(row => row.role === "user");
    if (latest && latest.prompt_images == null && latest.content?.includes("[Image attached at:")) {
      const parts = hydrateUserImages(latest.content, join(this.#opts.toolContext.profileHome, "attachments"));
      const images = Array.isArray(parts) ? parts.filter(part => part.type === "image") : [];
      latest.prompt_images = await this.#opts.store.snapshotMessageImages(latest.id, JSON.stringify(images));
    }
    return { system: this.#opts.systemPrompt, messages: [...summaryMessages(summaries), ...conversation.map(rowToMessage)] };
  }

  async #streamWithContextRecovery(): Promise<RoundOutput> {
    try {
      return await this.#stream();
    } catch (error) {
      if (!isContextOverflow(error) || this.#providerRanTool || this.#partial?.text || this.#partial?.calls.length ||
          this.#opts.signal?.aborted || !(await this.#compact(true, error instanceof PromptByteLimitError ? error.limitBytes : undefined))) throw error;
      this.#opts.signal?.throwIfAborted();
      return this.#stream();
    }
  }

  async #stream(): Promise<RoundOutput> {
    const { system, messages } = await span("load history", () => this.#history());
    const out: RoundOutput = { text: "", reasoning: "", signature: "", finishReason: "stop", calls: [] };
    this.#partial = out;
    this.#providerRanTool = false;
    const request = {
      sessionId: this.#opts.sessionId,
      source: this.#opts.toolContext.platform,
      systemPrompt: system,
      messages,
      tools: this.#opts.tools,
      agentHost: this.#opts.agentHost,
      maxTokens: this.#opts.maxTokens,
      reasoningEffort: this.#opts.reasoningEffort,
      serviceTier: this.#opts.serviceTier,
      signal: this.#opts.signal,
    };
    const onFallback = async (route: ModelRoute, error: unknown) => {
      await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId, role: "system", active: false, finishReason: "provider_fallback",
        content: `${route.provider} / ${route.model}: ${error instanceof Error ? error.message : String(error)}`,
      });
      this.#callbacks.onFallback?.(route, error);
    };
    setRound(this.#rounds);
    const sent = { messages: messages.length, historyChars: messages.reduce((n, m) => n + messageChars(m), 0), systemChars: system.length, tools: this.#opts.tools?.length ?? 0 };
    const round = startSpan("model round", sent);
    const firstToken = startSpan("time to first token");
    const parts = new ReplyTiming();
    const usageBefore = { ...this.#usage };
    let error = "";
    try {
      for await (const { route, event } of streamWithFallback(this.#opts.routes, request, onFallback, this.#opts.presetInstructions)) {
        this.#lastRoute = route;
        if (parts.saw(event)) continue;
        if (event.type === "text-delta" || event.type === "reasoning-delta" || event.type === "tool-call" || event.type === "provider-tool-start") firstToken();
        await this.#onEvent(route, event, out);
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message.slice(0, 300) : String(caught).slice(0, 300);
      throw caught;
    } finally {
      firstToken();
      parts.end();
      const route = this.#lastRoute;
      round({
        ...(route ? { provider: route.provider, model: route.model } : {}),
        inputTokens: this.#usage.inputTokens - usageBefore.inputTokens,
        outputTokens: this.#usage.outputTokens - usageBefore.outputTokens,
        cacheReadTokens: (this.#usage.cacheReadTokens ?? 0) - (usageBefore.cacheReadTokens ?? 0),
        cacheWriteTokens: (this.#usage.cacheWriteTokens ?? 0) - (usageBefore.cacheWriteTokens ?? 0),
        textChars: out.text.length, reasoningChars: out.reasoning.length, calls: out.calls.length, finishReason: out.finishReason,
        ...(error ? { error } : {}),
      });
    }
    if (!out.calls.length && !out.text.trim()) throw new Error("The model returned no answer or tool call");
    return out;
  }

  async #onEvent(route: ModelRoute, event: Exclude<StreamEvent, TimingEvent>, out: RoundOutput): Promise<void> {
    switch (event.type) {
      case "text-delta":
        out.text += event.text;
        this.#callbacks.onTextDelta?.(event.text);
        break;
      case "reasoning-delta":
        out.reasoning += event.text;
        this.#callbacks.onReasoningDelta?.(event.text);
        break;
      case "reasoning-signature":
        out.signature = event.signature;
        break;
      case "tool-call":
        out.calls.push(event.call);
        break;
      case "provider-tool-start":
        this.#providerRanTool = true;
        this.#toolPreambles.set(event.call.id, out.text);
        out.text = "";
        this.#callbacks.onToolStart?.(event.call);
        break;
      case "provider-tool-end": {
        endedSpan(`tool ${event.call.name}`, event.durationMs, { inProvider: true, callId: event.call.id, ...callDetail(event.call.name, event.call.arguments), resultChars: event.content.length, isError: event.isError,
          ...failureAttrs(event.isError ? failureOfText(event.call.name, event.content) : undefined) });
        const { sessionId, store } = this.#opts;
        await store.appendMessage({ sessionId, role: "assistant", content: this.#toolPreambles.get(event.call.id) ?? "", toolCalls: JSON.stringify([event.call]), finishReason: "tool_calls" });
        await store.appendMessage({ sessionId, role: "tool", toolCallId: event.call.id, toolName: event.call.name,
          content: capToolResult(event.content), finishReason: event.isError ? "tool_error" : null });
        this.#toolPreambles.delete(event.call.id);
        this.#callbacks.onToolEnd?.(event.call, event);
        if (!this.#toolPreambles.size && this.#opts.shouldPause?.()) throw new ProviderTurnPaused();

        break;
      }
      case "usage":
        addUsage(this.#usage, event.usage);
        // A provider that ran its own tools reports several calls added together, which says nothing about one prompt.
        this.#measuredTokens = this.#providerRanTool ? 0 : event.usage.inputTokens;
        await this.#opts.store.recordUsage({ sessionId: this.#opts.sessionId, model: route.model, provider: route.provider, ...event.usage });
        break;
      default:
        out.finishReason = event.finishReason;
    }
  }

  /** On abort, keep whatever text streamed so the transcript shows where it stopped. */
  async #streamFailed(error: unknown): Promise<TurnStatus> {
    if (!isAbort(error, this.#opts.signal)) {
      this.#error = error instanceof Error ? error.message : String(error);
      return "error";
    }
    const partial = this.#partial;
    if (partial && (partial.text || partial.reasoning)) {
      this.#lastText = partial.text;
      await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId,
        role: "assistant",
        content: partial.text,
        reasoning: partial.reasoning || null,
        finishReason: "interrupted",
      });
    }
    return "interrupted";
  }

  async #runTools(calls: ToolCall[]): Promise<ToolOutcome[]> {
    const ctx: ToolContext = { ...this.#opts.toolContext, sessionId: this.#opts.sessionId, signal: this.#opts.signal };
    const outcomes = await Promise.all(
      calls.map(async (call) => {
        this.#callbacks.onToolStart?.(call);
        const waiting = waitingOn(call.name, call.arguments);
        const end = startSpan(`tool ${call.name}`, { callId: call.id, ...callDetail(call.name, call.arguments), argsChars: JSON.stringify(call.arguments ?? {}).length, ...(waiting ? { waitingOn: waiting } : {}) });
        const outcome = await runTool(this.#opts.executor, call, ctx, this.#opts.signal);
        end({ resultChars: outcome.content.length, isError: outcome.isError, ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }), ...failureAttrs(outcome.failure) });
        this.#callbacks.onToolEnd?.(call, outcome);
        return outcome;
      }),
    );
    // Results go in call order so every tool call has its result right after the assistant message.
    for (const [i, call] of calls.entries()) {
      await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId,
        role: "tool",
        content: outcomes[i]!.content,
        toolCallId: call.id,
        toolName: call.name,
        finishReason: outcomes[i]!.isError ? "tool_error" : null,
      });
    }
    return outcomes;
  }

  #repeatedErrors(calls: ToolCall[], outcomes: ToolOutcome[]): boolean {
    if (!outcomes.every((o) => o.isError)) {
      this.#errorKey = "";
      this.#errorCount = 0;
      return false;
    }
    const key = calls
      .map((c, i) => `${c.name}:${JSON.stringify(c.arguments)}:${outcomes[i]!.content}`)
      .toSorted()
      .join("|");
    this.#errorCount = key === this.#errorKey ? this.#errorCount + 1 : 1;
    this.#errorKey = key;
    if (this.#errorCount < (this.#opts.maxRepeatedErrors ?? 3)) return false;
    this.#error = outcomes[0]!.content;
    return true;
  }

  async #injectSteering(): Promise<boolean> {
    const queued = this.#opts.steering?.drain() ?? [];
    for (const message of queued) {
      const row = await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId,
        role: "user",
        content: message.content,
        promptImages: message.promptImages,
        timestamp: message.timestamp,
        displayKind: "steer",
        sender: message.sender,
      });
      this.#callbacks.onSteer?.(message.content, message.id, row.id);
    }
    return queued.length > 0;
  }

  #finish(status: TurnStatus): TurnResult {
    const result: TurnResult = { status, text: this.#lastText, rounds: this.#rounds, usage: this.#usage };
    annotate({
      status, rounds: this.#rounds, inputTokens: this.#usage.inputTokens, outputTokens: this.#usage.outputTokens,
      cacheReadTokens: this.#usage.cacheReadTokens ?? 0, cacheWriteTokens: this.#usage.cacheWriteTokens ?? 0,
      ...(this.#error ? { error: this.#error.slice(0, 300) } : {}),
    });
    if (this.#lastRoute) result.route = { provider: this.#lastRoute.provider, model: this.#lastRoute.model };
    if (this.#error) result.error = this.#error;
    this.#callbacks.onTurnComplete?.(result);
    return result;
  }
}

export function runAgentTurn(opts: RunTurnOptions): Promise<TurnResult> {
  return new TurnRunner(opts).run();
}
