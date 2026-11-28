import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { serveAgyTools } from "./agy-mcp.ts";
import { ProviderHttpError } from "./http.ts";
import type { AgentToolHost, StreamEvent, ToolCall } from "./types.ts";

const TOOL_RUN_LIMIT_MS = 30 * 60_000;

export type AcpPromptPart = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };
type Update = {
  sessionUpdate: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  kind?: string;
  content?: { type: string; text?: string } | unknown[];
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
};

function nakoTool(update: Update, host?: AgentToolHost): string | undefined {
  const direct = /^Run mcp_nako_([\w-]+)\??$/.exec(update.title ?? "")?.[1];
  const raw = update.rawInput;
  const proxy =
    raw?.ServerName === "nako" && typeof raw.ToolName === "string" && update.title === `MCP Tool ${raw.ToolName}?`
      ? raw.ToolName
      : undefined;
  const name = direct ?? proxy;
  return host?.tools.some((tool) => tool.name === name) ? name : undefined;
}

type AcpResult = {
  agentCapabilities?: {
    promptCapabilities?: { image?: boolean };
    _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
  };
  sessionId?: string;
  models?: { currentModelId?: string };
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; thoughtTokens?: number; cachedReadTokens?: number };
};

function canAppendSystem(caps: AcpResult["agentCapabilities"]): boolean {
  return caps?.["_meta"]?.antigravity?.systemPrompt?.append === true;
}

function* finishTurn(result: AcpResult, answer: string): Generator<StreamEvent> {
  const { stopReason, usage } = result;
  if (stopReason !== "end_turn") throw new Error(`Antigravity turn ended: ${stopReason}`);
  if (!answer.trim()) throw new Error("Antigravity returned no final answer");
  if (usage)
    yield {
      type: "usage",
      usage: {
        inputTokens: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0),
        outputTokens: usage.outputTokens ?? 0,
        reasoningTokens: usage.thoughtTokens ?? 0,
        cacheReadTokens: usage.cachedReadTokens ?? 0,
      },
    };
  yield { type: "done", finishReason: "stop" };
}

class AcpTranscript {
  answer = "";
  readonly running = new Map<string, { call: ToolCall; started: number }>();
  readonly seen = new Set<string>();
  constructor(readonly host?: AgentToolHost) {}

  *update(u: Update): Generator<StreamEvent> {
    if (!Array.isArray(u.content) && u.content?.type === "text" && u.content.text) {
      if (u.sessionUpdate === "agent_message_chunk") {
        this.answer += u.content.text;
        yield { type: "text-delta", text: u.content.text };
      }
      if (u.sessionUpdate === "agent_thought_chunk") yield { type: "reasoning-delta", text: u.content.text };
    }
    yield* this.tool(u);
  }
  *interrupted(reason: string): Generator<StreamEvent> {
    for (const entry of this.running.values()) {
      yield { type: "provider-tool-end", call: entry.call, content: reason, isError: true, durationMs: performance.now() - entry.started };
    }
    this.running.clear();
  }

  *tool(u: Update): Generator<StreamEvent> {
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
    const id = u.toolCallId;
    if (!id || this.seen.has(id)) return;
    let entry = this.running.get(id);
    if (!entry) {
      const name = nakoTool(u, this.host);
      if (!name && !this.host?.nativeTools)
        throw new Error(`Antigravity attempted an unavailable tool: ${u.title ?? u.kind}`);
      entry = {
        call: {
          id: `agy_${randomUUID()}`,
          name: name ?? `agy_${(u.kind ?? "tool").replace(/[^a-zA-Z0-9_-]/g, "_")}`,
          arguments: name ? (u.rawInput ?? {}) : { title: u.title, ...u.rawInput },
        },
        started: performance.now(),
      };
      this.running.set(id, entry);
      this.answer = "";
      yield { type: "provider-tool-start", call: entry.call };
    }
    if (u.rawInput) Object.assign(entry.call.arguments, u.rawInput);
    if (u.status === "completed" || u.status === "failed") {
      this.running.delete(id);
      this.seen.add(id);
      const output = u.rawOutput ?? u.content ?? u.status;
      yield {
        type: "provider-tool-end",
        call: entry.call,
        content: typeof output === "string" ? output : JSON.stringify(output),
        isError: u.status === "failed",
        durationMs: performance.now() - entry.started,
      };
    }
  }
}

async function permissionOutcome(
  params: { toolCall: Update; options: { kind: string; optionId: string }[] },
  host: AgentToolHost | undefined,
  signal: AbortSignal,
) {
  const u = params.toolCall;
  let allow = false;
  try {
    allow =
      !!nakoTool(u, host) ||
      !!(host?.nativeTools && (await host.approve(u.title ?? "Antigravity tool", u.rawInput ?? {}, signal)));
  } catch {
    /* No available approval channel. */
  }
  const option = params.options.find((o) => o.kind === (allow ? "allow_once" : "reject_once"));
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

export async function* agySession(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  model: string,
  prompt: AcpPromptPart[],
  host: AgentToolHost | undefined,
  parent: AbortSignal | undefined,
  timeoutMs: number,
  systemPrompt?: string,
): AsyncGenerator<StreamEvent> {
  parent?.throwIfAborted();
  const idle = new AbortController();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, idle.signal, ...(parent ? [parent] : [])]);
  const bridge = host?.tools.length ? serveAgyTools(host, signal) : undefined;
  const geminiDir = privateGeminiDir(env, bridge, host);
  const proc = Bun.spawn([...command, "acp", "--include-default-customizations=false", ...geminiDir.args], {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const lines = createInterface({
    input: Readable.from(proc.stdout as AsyncIterable<Uint8Array>),
    crlfDelay: Infinity,
  });
  const stop = () => {
    proc.kill();
    lines.close();
  };
  signal.addEventListener("abort", stop, { once: true });
  let timer: ReturnType<typeof setTimeout>;
  let awaitingApproval = 0;
  const resetTimer = () => {
    clearTimeout(timer);
    if (awaitingApproval) return;
    const limit = quietLimit(transcript.running.size > 0, timeoutMs);
    timer = setTimeout(() => idle.abort(new Error(limit.message)), limit.ms);
  };
  const send = (data: object) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
  let sessionId = "";
  let appendedSystem = false;
  const submit = () =>
    send({
      id: 4,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: !appendedSystem && systemPrompt
          ? [{ type: "text", text: systemPrompt + "\n\n" }, ...prompt]
          : prompt,
      },
    });
  const transcript = new AcpTranscript(host);
  function* responseEvents(frame: { id: number; result: AcpResult }): Generator<StreamEvent> {
    if (frame.id === 1) {
      const caps = frame.result.agentCapabilities;
      if (prompt.some(part => part.type === "image") && !caps?.promptCapabilities?.image) throw new Error("Antigravity CLI lacks image support");
      appendedSystem = !!systemPrompt && canAppendSystem(caps);
      send({
        id: 2,
        method: "session/new",
        params: {
          cwd,
          mcpServers: [],
          ...(appendedSystem ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
        },
      });
    } else if (frame.id === 2) {
      sessionId = frame.result.sessionId ?? "";
      if (!sessionId) throw new Error("Antigravity returned no session id");
      if (model && model !== frame.result.models?.currentModelId)
        send({ id: 3, method: "session/set_model", params: { sessionId, modelId: model } });
      else submit();
    } else if (frame.id === 3) {
      submit();
    } else if (frame.id === 4) {
      if (transcript.running.size) throw new Error("Antigravity ended the turn with unfinished tools");
      yield* finishTurn(frame.result, transcript.answer);
    }
  }
  resetTimer();
  try {
    send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    for await (const line of lines) {
      signal.throwIfAborted();
      const frame = JSON.parse(line);
      resetTimer();
      if (frame.method === "session/update") {
        if (frame.params.sessionId && frame.params.sessionId !== sessionId) continue;
        yield* transcript.update(frame.params.update);
        resetTimer();
      } else if (frame.method === "session/request_permission") {
        awaitingApproval++;
        resetTimer();
        void permissionOutcome(frame.params, host, signal)
          .then((outcome) => {
            if (signal.aborted) return undefined;
            send({ id: frame.id, result: { outcome } });
            awaitingApproval--;
            return resetTimer();
          })
          .catch((error) => idle.abort(error));
      } else if (frame.method && frame.id !== undefined) {
        send({ id: frame.id, error: { code: -32601, message: "Client capability unavailable" } });
      } else if (frame.error) {
        const detail = String(frame.error.message);
        throw new ProviderHttpError("antigravity", /RESOURCE_EXHAUSTED|429/.test(detail) ? 429 : 500, detail);
      } else {
        yield* responseEvents(frame);
        if (frame.id === 4) return;
      }
    }
    signal.throwIfAborted();
    throw new Error("Antigravity session closed without a response");
  } catch (error) {
    stop();
    yield* transcript.interrupted(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    clearTimeout(timer!);
    lifetime.abort();
    signal.removeEventListener("abort", stop);
    await bridge?.close();
    stop();
    await proc.exited;
    geminiDir.remove();
  }
}

/** A running tool is quiet on purpose; only a tool that never finishes should end the turn. */
function quietLimit(toolRunning: boolean, timeoutMs: number): { ms: number; message: string } {
  return toolRunning
    ? { ms: TOOL_RUN_LIMIT_MS, message: `Antigravity tool call ran longer than ${TOOL_RUN_LIMIT_MS / 60_000} minutes` }
    : { ms: timeoutMs, message: `Antigravity response exceeded ${timeoutMs / 1000} seconds of inactivity` };
}

/**
 * A per-turn Gemini dir whose mcp_config.json declares the nako server. agy caps every call to a
 * server passed in session/new at three minutes; only a config-file entry can lift that, and Nako's
 * own tools (long commands, approvals) can run longer. Conversations and sign-in stay in the real dir.
 */
function privateGeminiDir(
  env: Record<string, string | undefined>,
  bridge: ReturnType<typeof serveAgyTools> | undefined,
  host: AgentToolHost | undefined,
): { args: string[]; remove(): void } {
  if (!bridge || !host) return { args: [], remove: () => {} };
  const server = bridge.config;
  const dir = mkdtempSync(join(tmpdir(), "nako-agy-gemini-"));
  symlinkSync(join(env.HOME ?? homedir(), ".gemini", "antigravity-cli"), join(dir, "antigravity-cli"));
  mkdirSync(join(dir, "config"));
  const entry = {
    command: server.command,
    args: server.args,
    env: Object.fromEntries(server.env.map((e) => [e.name, e.value])),
    timeoutSeconds: -1,
    tools: Object.fromEntries(host.tools.map((tool) => [tool.name, { eager: true }])),
  };
  writeFileSync(join(dir, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { [server.name]: entry } }), { mode: 0o600 });
  return { args: ["--gemini-dir", dir], remove: () => rmSync(dir, { recursive: true, force: true }) };
}
