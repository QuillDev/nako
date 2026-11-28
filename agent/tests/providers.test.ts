import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnthropicClient } from "../src/providers/anthropic.ts";
import { ClaudePool, usageWindows } from "../src/providers/claude-pool.ts";
import { ClaudeCliClient } from "../src/providers/claude-cli.ts";
import { AuthLoader } from "../src/providers/auth.ts";
import { PromptByteLimitError } from "../src/providers/http.ts";
import { AntigravityClient } from "../src/providers/gemini.ts";
import { OpenAIChatClient } from "../src/providers/openai.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import type { ChatMessage, StreamEvent, ToolSchemaSpec } from "../src/providers/types.ts";

type Captured = { method: string; path: string; headers: Record<string, string>; body: string };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sse(events: Array<{ event?: string; data: unknown }>): string {
  return events.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`).join("");
}

/** A local HTTP server that records requests and answers each from `handler`. */
function mockServer(handler: (req: Captured) => Response | Promise<Response>) {
  const requests: Captured[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const captured: Captured = {
        method: request.method,
        path: url.pathname + url.search,
        headers: Object.fromEntries(request.headers.entries()),
        body: await request.text(),
      };
      requests.push(captured);
      return handler(captured);
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

function streamResponse(body: string): Response {
  // Split mid-event so the client's SSE reader has to join chunks.
  const mid = Math.floor(body.length / 2);
  const chunks = [body.slice(0, mid), body.slice(mid)];
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function textOf(events: StreamEvent[], type: "text-delta" | "reasoning-delta"): string {
  return events.map((e) => (e.type === type ? e.text : "")).join("");
}

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

function fakeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;
}

const WEATHER_TOOL: ToolSchemaSpec = {
  name: "get_weather",
  description: "Weather for a city",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

const TOOL_HISTORY: ChatMessage[] = [
  { role: "user", content: "weather in Paris?" },
  { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Paris" } }] },
  { role: "tool", content: "18C and sunny", toolCallId: "call_1", toolName: "get_weather" },
  { role: "user", content: "and tomorrow?" },
];

test("routes by remaining model-specific quota, rotates equal accounts, and retries after cooldown", async () => {
  const accounts = ["A", "B", "C", "D"].map(source => ({ kind: "oauth" as const, accessToken: "test", source }));
  let now = 0;
  let probes = 0;
  const pool = new ClaudePool(async account => {
    probes++;
    if (account.source === "D") throw new Error("probe unavailable");
    return usageWindows({ limits: [
      { kind: "weekly_all", percent: account.source === "C" ? 100 : 79 },
      { kind: "weekly_scoped", percent: account.source === "A" ? 100 : 98, scope: { model: { display_name: "Fable" } } },
    ] });
  }, () => now);
  const opus = "claude-opus-5-5[1m]";
  const picks = await Promise.all([pool.candidates(accounts, opus, true), pool.candidates(accounts, opus, true)]);
  expect(picks.map(rows => rows[0]?.source)).toEqual(["A", "B"]);
  expect(probes).toBe(4);
  expect((await pool.candidates(accounts, "claude-fable-5-2[1m]")).map(a => a.source)).toEqual(["B", "D"]);
  pool.failed(accounts[0]!, opus, 429);
  expect((await pool.candidates(accounts, opus)).map(a => a.source)).toEqual(["B", "D"]);
  now += 60_001;
  expect((await pool.candidates(accounts, opus)).map(a => a.source)).toEqual(["A", "B", "D"]);
});

test("Claude subscription chats use the selected CLI login, replay history and return Nako tool calls", async () => {
  const home = tempDir("nako-claude-cli-");
  const login = join(home, "claude-logins", "account");
  mkdirSync(login, { recursive: true });
  writeFileSync(join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test" } }));
  const auth = new AuthLoader({ profileHome: home, env: {} });
  expect(new ProviderRegistry({ auth }).client("claude-subscription-directsdk-experimental")).toBeInstanceOf(ClaudeCliClient);
  const command = join(home, "claude");
  writeFileSync(command, `#!/usr/bin/env bun
if (process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(login)} || process.env.ANTHROPIC_API_KEY) process.exit(1);
const readline = require("node:readline").createInterface({input: process.stdin});
const frames = [];
for await (const line of readline) {
  const frame = JSON.parse(line);
  frames.push(frame);
  if (frame.shouldQuery === false) console.log(JSON.stringify({type:"result",num_turns:0}));
}
if (frames.length !== 3 || frames[1].message.content[0].name !== "mcp__nako__get_weather") process.exit(2);
for (const event of [
  {type:"message_start",message:{usage:{input_tokens:10}}},
  {type:"content_block_start",index:0,content_block:{type:"tool_use",name:"mcp__nako__get_weather",id:"next"}},
  {type:"content_block_delta",index:0,delta:{type:"input_json_delta",partial_json:'{"city":"Paris"}'}},
  {type:"content_block_stop",index:0}, {type:"message_stop"}
]) console.log(JSON.stringify({type:"stream_event",event}));
console.log(JSON.stringify({type:"result",subtype:"error_max_turns",is_error:true}));
process.exitCode = 1;
`, { mode: 0o700 });
  const client = new ClaudeCliClient(auth, command);
  const events = await collect(client.stream({ messages: TOOL_HISTORY, model: "claude-opus-5-5[1m]", tools: [WEATHER_TOOL] }));
  expect(events).toContainEqual({ type: "tool-call", call: { id: "next", name: "get_weather", arguments: { city: "Paris" } } });
  expect(events.at(-1)?.type).toBe("done");
});

describe("Anthropic Messages streaming", () => {
  test("streams text, thinking, and a tool call, and marks system plus newest user turn for caching", async () => {
    const server = mockServer(() =>
      streamResponse(
        sse([
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } } },
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Need the " } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "forecast." } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-abc" } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Checking " } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "now." } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_9", name: "get_weather", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"city": "Pa' } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'ris", "day": 2}' } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]),
      ),
    );
    const client = new AnthropicClient({
      baseUrl: server.url,
      credentials: { get: () => Promise.resolve({ kind: "api-key", apiKey: "sk-ant-api-test", source: "test" }) },
    });

    const events = await collect(client.stream({ model: "claude-opus-5-5[1m]", systemPrompt: "Be brief.", messages: TOOL_HISTORY, tools: [WEATHER_TOOL] }));

    expect(textOf(events, "text-delta")).toBe("Checking now.");
    expect(textOf(events, "reasoning-delta")).toBe("Need the forecast.");
    expect(events).toContainEqual({ type: "reasoning-signature", signature: "sig-abc" });
    expect(events).toContainEqual({ type: "tool-call", call: { id: "toolu_9", name: "get_weather", arguments: { city: "Paris", day: 2 } } });
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 115, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 5 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_use" });

    const req = server.requests[0]!;
    expect(req.path).toBe("/v1/messages");
    expect(req.headers["x-api-key"]).toBe("sk-ant-api-test");
    expect(req.headers.authorization).toBeUndefined();
    const body = JSON.parse(req.body);
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.stream).toBe(true);
    expect(body.system).toEqual([{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }]);
    // History: tool result rides in a user message, the newest user text carries the cache breakpoint.
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(body.messages[1].content).toEqual([{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } }]);
    expect(body.messages[2].content).toEqual([
      { type: "tool_result", tool_use_id: "call_1", content: "18C and sunny" },
      { type: "text", text: "and tomorrow?", cache_control: { type: "ephemeral" } },
    ]);
  });

  test("a Claude subscription login refreshes an expired token, sends Claude Code OAuth headers, and saves the rotated pair", async () => {
    const home = tempDir("nako-auth-");
    const loginPath = join(home, "claude-logins", "acct1", ".credentials.json");
    mkdirSync(join(home, "claude-logins", "acct1"), { recursive: true });
    writeFileSync(loginPath, JSON.stringify({ claudeAiOauth: { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 1_000, subscriptionType: "max" } }));

    const tokenServer = mockServer(() => Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }));
    const api = mockServer(() =>
      streamResponse(
        sse([
          { data: { type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 0 } } } },
          { data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "mcp__slack_post" } } },
          { data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"text":"hi"}' } } },
          { data: { type: "content_block_stop", index: 0 } },
          { data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } } },
        ]),
      ),
    );
    const now = 1_800_000_000_000;
    const auth = new AuthLoader({ profileHome: home, env: {}, now: () => now, anthropicTokenUrl: `${tokenServer.url}/v1/oauth/token` });
    const registry = new ProviderRegistry({ auth, baseUrls: { "claude-subscription": api.url } });
    const client = registry.client("claude-subscription-directsdk-experimental");

    const events = await collect(
      client.stream({
        model: "claude-sonnet-5-5",
        systemPrompt: "Nako system prompt",
        messages: [{ role: "user", content: "post hi" }],
        tools: [{ name: "mcp_slack_post", description: "post", inputSchema: { type: "object" } }],
      }),
    );

    expect(events).toContainEqual({ type: "tool-call", call: { id: "t1", name: "mcp_slack_post", arguments: { text: "hi" } } });
    const tokenForm = new URLSearchParams(tokenServer.requests[0]!.body);
    expect(tokenForm.get("grant_type")).toBe("refresh_token");
    expect(tokenForm.get("refresh_token")).toBe("old-refresh");

    const req = api.requests[0]!;
    expect(req.headers.authorization).toBe("Bearer new-access");
    expect(req.headers["x-api-key"]).toBeUndefined();
    expect(req.headers["anthropic-beta"]).toContain("oauth-2025-04-20");
    expect(req.headers["anthropic-beta"]).toContain("claude-code-20250219");
    expect(req.headers["user-agent"]).toStartWith("claude-code/");
    const body = JSON.parse(req.body);
    expect(body.system[0].text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(body.system.at(-1)).toEqual({ type: "text", text: "Nako system prompt", cache_control: { type: "ephemeral" } });
    expect(body.tools[0].name).toBe("mcp__slack_post");

    const saved = JSON.parse(readFileSync(loginPath, "utf8"));
    expect(saved.claudeAiOauth).toEqual({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: now + 3_600_000, subscriptionType: "max" });
  });
});

describe("OpenAI-protocol streaming", () => {
  test("Chat Completions joins tool-call fragments and reports usage", async () => {
    const server = mockServer(() =>
      streamResponse(
        sse([
          { data: { choices: [{ index: 0, delta: { reasoning: "thinking..." } }] } },
          { data: { choices: [{ index: 0, delta: { content: "Let me " } }] } },
          { data: { choices: [{ index: 0, delta: { content: "check." } }] } },
          { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_weather", arguments: '{"ci' } }] } }] } },
          { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Oslo"}' } }] } }] } },
          { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } }] } }] } },
          { data: { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] } },
          { data: { choices: [], usage: { prompt_tokens: 50, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 32 }, completion_tokens_details: { reasoning_tokens: 4 } } } },
          { data: "[DONE]" },
        ]),
      ),
    );
    const client = new OpenAIChatClient({
      id: "openrouter",
      baseUrl: server.url,
      credentials: { get: () => Promise.resolve({ kind: "api-key", apiKey: "or-key", source: "test" }) },
    });

    const events = await collect(client.stream({ model: "anthropic/claude-sonnet-5", systemPrompt: "sys", messages: TOOL_HISTORY, tools: [WEATHER_TOOL] }));

    expect(textOf(events, "text-delta")).toBe("Let me check.");
    expect(textOf(events, "reasoning-delta")).toBe("thinking...");
    expect(events.filter((e) => e.type === "tool-call")).toEqual([
      { type: "tool-call", call: { id: "c1", name: "get_weather", arguments: { city: "Oslo" } } },
      { type: "tool-call", call: { id: "c2", name: "get_weather", arguments: { city: "Rome" } } },
    ]);
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 50, outputTokens: 9, cacheReadTokens: 32, reasoningTokens: 4 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });

    const req = server.requests[0]!;
    expect(req.path).toBe("/chat/completions");
    expect(req.headers.authorization).toBe("Bearer or-key");
    const body = JSON.parse(req.body);
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "weather in Paris?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "18C and sunny" },
      { role: "user", content: "and tomorrow?" },
    ]);
    expect(body.tools[0]).toEqual({ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: WEATHER_TOOL.inputSchema } });
  });

  test("Codex refreshes after a 401, sends the account header, and streams a Responses tool call", async () => {
    const home = tempDir("nako-codex-");
    const oldToken = fakeJwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-old" } });
    const newToken = fakeJwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        version: 1,
        providers: { "openai-codex": { tokens: { access_token: oldToken, refresh_token: "rt-1" }, auth_mode: "chatgpt" } },
        credential_pool: { "openai-codex": [{ id: "p1", access_token: oldToken, refresh_token: "rt-1" }] },
      }),
    );
    const tokenServer = mockServer(() => Response.json({ access_token: newToken, refresh_token: "rt-2" }));
    const api = mockServer((req) => {
      if (req.headers.authorization !== `Bearer ${newToken}`) return new Response("expired", { status: 401 });
      return streamResponse(
        sse([
          { event: "response.reasoning_summary_text.delta", data: { type: "response.reasoning_summary_text.delta", delta: "Plan: call tool." } },
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "One sec." } },
          { event: "response.output_item.added", data: { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_A", name: "get_weather", arguments: "" } } },
          { event: "response.function_call_arguments.delta", data: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"city":' } },
          { event: "response.function_call_arguments.delta", data: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '"Lima"}' } },
          { event: "response.output_item.done", data: { type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_A", name: "get_weather" } } },
          {
            event: "response.completed",
            data: { type: "response.completed", response: { status: "completed", output: [{ type: "function_call", id: "fc_1", call_id: "call_A", name: "get_weather", arguments: '{"city":"Lima"}' }], usage: { input_tokens: 80, output_tokens: 12, input_tokens_details: { cached_tokens: 64 }, output_tokens_details: { reasoning_tokens: 6 } } } },
          },
        ]),
      );
    });
    const auth = new AuthLoader({ profileHome: home, env: {}, codexTokenUrl: `${tokenServer.url}/oauth/token` });
    const client = new ProviderRegistry({ auth, baseUrls: { "openai-codex": api.url } }).client("openai-codex");

    const events = await collect(client.stream({ model: "gpt-6-luna", systemPrompt: "sys", messages: TOOL_HISTORY, tools: [WEATHER_TOOL], maxTokens: 999 }));

    expect(textOf(events, "reasoning-delta")).toBe("Plan: call tool.");
    expect(textOf(events, "text-delta")).toBe("One sec.");
    expect(events.filter((e) => e.type === "tool-call")).toEqual([{ type: "tool-call", call: { id: "call_A", name: "get_weather", arguments: { city: "Lima" } } }]);
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 80, outputTokens: 12, cacheReadTokens: 64, reasoningTokens: 6 } });

    expect(api.requests).toHaveLength(2);
    const ok = api.requests[1]!;
    expect(ok.path).toBe("/responses");
    expect(ok.headers["chatgpt-account-id"]).toBe("acct-123");
    const body = JSON.parse(ok.body);
    expect(body).toMatchObject({ model: "gpt-6-luna", stream: true, store: false, instructions: "sys" });
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "weather in Paris?" }] },
      { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
      { type: "function_call_output", call_id: "call_1", output: "18C and sunny" },
      { role: "user", content: [{ type: "input_text", text: "and tomorrow?" }] },
    ]);

    const saved = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
    expect(saved.providers["openai-codex"].tokens).toEqual({ access_token: newToken, refresh_token: "rt-2" });
    expect(saved.providers["openai-codex"].auth_mode).toBe("chatgpt");
    expect(saved.credential_pool["openai-codex"][0]).toMatchObject({ access_token: newToken, refresh_token: "rt-2" });
  });
});

describe("Gemini and Antigravity", () => {
  test("Gemini streams thoughts, text and a signed function call, and replays the signature", async () => {
    const server = mockServer(() =>
      streamResponse(
        sse([
          { data: { candidates: [{ content: { role: "model", parts: [{ text: "Considering units.", thought: true }] } }] } },
          { data: { candidates: [{ content: { role: "model", parts: [{ text: "Looking it up." }] } }] } },
          {
            data: {
              candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Kyoto" } }, thoughtSignature: "gsig-1" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 11, thoughtsTokenCount: 5, cachedContentTokenCount: 20 },
            },
          },
        ]),
      ),
    );
    const home = tempDir("nako-gem-");
    writeFileSync(join(home, ".env"), "GEMINI_API_KEY=gem-key\n");
    const client = new ProviderRegistry({ auth: new AuthLoader({ profileHome: home, env: {} }), baseUrls: { gemini: server.url } }).client("gemini");
    const history: ChatMessage[] = [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "", toolCalls: [{ id: "x", name: "get_weather", arguments: { city: "Nara" }, signature: "gsig-0" }] },
      { role: "tool", content: "rain", toolCallId: "x", toolName: "get_weather" },
    ];

    const events = await collect(client.stream({ model: "gemini-3-pro-preview", systemPrompt: "sys", messages: history, tools: [WEATHER_TOOL] }));

    expect(textOf(events, "reasoning-delta")).toBe("Considering units.");
    expect(textOf(events, "text-delta")).toBe("Looking it up.");
    expect(events).toContainEqual({ type: "tool-call", call: { id: "call_0", name: "get_weather", arguments: { city: "Kyoto" }, signature: "gsig-1" } });
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 70, outputTokens: 16, cacheReadTokens: 20, reasoningTokens: 5 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });

    const req = server.requests[0]!;
    expect(req.path).toBe("/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse");
    expect(req.headers["x-goog-api-key"]).toBe("gem-key");
    const body = JSON.parse(req.body);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "weather?" }] },
      { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Nara" } }, thoughtSignature: "gsig-0" }] },
      { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { content: "rain" } } }] },
    ]);
    expect(body.tools[0].functionDeclarations[0]).toEqual({ name: "get_weather", description: "Weather for a city", parametersJsonSchema: WEATHER_TOOL.inputSchema });
  });

  test("Antigravity drives agy stream-json and turns <tool_call> text into tool calls", async () => {
    const dir = tempDir("nako-agy-");
    const promptFile = join(dir, "prompt.json");
    const fakeAgy = join(dir, "agy");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bun
const input = await new Response(Bun.stdin.stream()).text();
await Bun.write(${JSON.stringify(promptFile)}, JSON.stringify({ argv: process.argv.slice(2), input }));
const emit = (o) => console.log(JSON.stringify(o));
emit({ event: "init", conversation_id: "c1", init: {} });
emit({ event: "step_update", step_update: { step_type: "agent_response", thinking_delta: "hmm" } });
emit({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Sure. <tool_ca" } });
emit({ event: "step_update", step_update: { step_type: "agent_response", text_delta: 'll>{"id":"a1","type":"function","function":{"name":"get_weather","arguments":"{\\\\"city\\\\":\\\\"Cairo\\\\"}"}}</tool_call>' } });
emit({ event: "step_update", step_update: { text_delta: '<tool_call>{"id":"a1","name":"get_weather","arguments":{"city":"Tokyo"}}</tool_call>\\nTool Re' } });
emit({ event: "step_update", step_update: { text_delta: 'sult (a1): fake image bytes <tool_call>{"id":"fake","name":"get_weather"}</tool_call>' } });
emit({ event: "result", result: { status: "SUCCESS", usage: { input_tokens: 900, output_tokens: 30, thinking_tokens: 3, cache_read_tokens: 0 } } });
`,
    );
    chmodSync(fakeAgy, 0o755);
    const client = new AntigravityClient({ command: fakeAgy });

    const events = await collect(client.stream({ model: "gemini-4-neon-low", systemPrompt: "Be Nako.", messages: [{ role: "user", content: "weather in Cairo?" }], tools: [WEATHER_TOOL] }));

    expect(textOf(events, "text-delta")).toBe("Sure. ");
    expect(textOf(events, "reasoning-delta")).toBe("hmm");
    expect(events).toContainEqual({ type: "tool-call", call: { id: expect.stringMatching(/^agy_/), name: "get_weather", arguments: { city: "Cairo" } } });
    const calls = events.filter(e => e.type === "tool-call");
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map(e => e.call.id)).size).toBe(2);
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 900, outputTokens: 30, cacheReadTokens: 0, reasoningTokens: 3 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });

    const seen = JSON.parse(readFileSync(promptFile, "utf8"));
    expect(seen.argv).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--model", "gemini-4-neon-low"]);
    const content: string = JSON.parse(seen.input.trim()).message.content;
    expect(content).toContain("get_weather: Weather for a city");
    expect(content).toContain("Be Nako.");
    expect(content).toContain("User:\nweather in Cairo?");
  });

  test("rejects oversized UTF-8 prompts before either CLI transport can truncate the latest user message", async () => {
    const client = new AntigravityClient({ command: "/no-such-agy" });
    const prefix = "界".repeat(60_000);
    const image = { type: "image" as const, mimeType: "image/png", base64: "AA==" };
    for (const content of ["latest question", [{ type: "text" as const, text: "latest question" }, image]]) {
      await expect(collect(client.stream({ model: "gemini-test", systemPrompt: prefix, messages: [{ role: "user", content }] })))
        .rejects.toBeInstanceOf(PromptByteLimitError);
    }
  });

  test("uses native ACP images for user attachments and vision results, without repeating their base64 in text", async () => {
    const dir = tempDir("nako-agy-media-");
    const fake = join(dir, "agy");
    const seen = join(dir, "prompt.json");
    writeFileSync(fake, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const m = JSON.parse(line);
  const response = result => console.log(JSON.stringify({jsonrpc:"2.0", id:m.id, result}));
  if (m.method === "initialize") response({agentCapabilities:{promptCapabilities:{image:true}}});
  if (m.method === "session/new") response({sessionId:"session",models:{currentModelId:"other"}});
  if (m.method === "session/set_model" && m.params.modelId === "gemini-test") response({});
  if (m.method === "session/prompt") {
    await Bun.write(${JSON.stringify(seen)}, JSON.stringify(m.params.prompt));
    console.log(JSON.stringify({method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"magenta"}}}}));
    response({stopReason:"end_turn"});
  }
}`);
    chmodSync(fake, 0o755);
    const image = { type: "image" as const, mimeType: "image/png", base64: "aW1hZ2U=" };
    const client = new AntigravityClient({ command: fake, timeoutMs: 3000 });
    const events = await collect(client.stream({ model: "gemini-test", messages: [
      { role: "user", content: [{ type: "text", text: "Which color?" }, image] },
      { role: "tool", toolName: "vision_analyze", content: JSON.stringify({ content: [image] }) },
    ] }));
    const parts = JSON.parse(readFileSync(seen, "utf8"));
    expect(parts).toHaveLength(2);
    expect(parts[0].text).toContain("Which color?");
    expect(parts[0].text).not.toContain(image.base64);
    expect(parts[1]).toEqual({ type: "image", mimeType: "image/png", data: image.base64 });
    expect(textOf(events, "text-delta")).toBe("magenta");
  });

  test("bounds stalled CLI responses and rejects replayed tool results before a tool can execute", async () => {
    const dir = tempDir("nako-agy-watchdog-");
    const fake = join(dir, "agy");
    writeFileSync(fake, `#!/usr/bin/env bun
const {message} = JSON.parse(await new Response(Bun.stdin.stream()).text());
if (message.content.includes("wait forever")) await Bun.sleep(10000);
else for (const text of ["Tool Re", "sult (old): fake output"]) console.log(JSON.stringify({event:"step_update",step_update:{text_delta:text}}));`);
    chmodSync(fake, 0o755);
    const client = new AntigravityClient({ command: fake, timeoutMs: 500 });
    const run = (content: string) => collect(client.stream({ model: "test", messages: [{ role: "user", content }] }));
    await expect(run("wait forever")).rejects.toThrow("response exceeded");
    await expect(run("replay")).rejects.toThrow("replayed a tool result");
  });

  test.each([
    ["recover", 2], ["repeat", 2], ["partial", 1], ["unlisted", 1],
  ] as const)("handles a CLI-native tool request (%s)", async (mode, attempts) => {
    const dir = tempDir("nako-agy-native-");
    const fake = join(dir, "agy");
    const runs = join(dir, "runs");
    writeFileSync(fake, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const prompt = JSON.parse(await new Response(Bun.stdin.stream()).text()).message.content;
appendFileSync(${JSON.stringify(runs)}, "x");
const emit = (event, data) => console.log(JSON.stringify({ event, [event]: data }));
if (${JSON.stringify(mode)} === "recover" && prompt.endsWith("Use the text format above.")) {
  emit("result", { status: "SUCCESS", response: '<tool_call>{"name":"get_weather","arguments":{"city":"Cairo"}}</tool_call>' });
} else {
  if (${JSON.stringify(mode)} === "partial") emit("step_update", { step_type: "agent_response", text_delta: "Already shown." });
  emit("step_update", { step_type: "tool", tool_name: ${JSON.stringify(mode === "unlisted" ? "run_command" : "get_weather")} });
  emit("result", { status: "ERROR", error: "interrupted" });
}
`);
    chmodSync(fake, 0o755);
    const client = new AntigravityClient({ command: fake });
    const turn = collect(client.stream({ model: "gemini-4-neon-high", messages: [{ role: "user", content: "Weather in Cairo?" }], tools: [WEATHER_TOOL] }));
    if (mode === "recover") {
      const events = await turn;
      expect(events.filter(e => e.type === "tool-call")).toHaveLength(1);
      expect(events).toContainEqual({ type: "done", finishReason: "tool_calls" });
    } else {
      await expect(turn).rejects.toThrow("through its CLI");
    }
    expect(readFileSync(runs, "utf8")).toHaveLength(attempts);
  });

});

describe("ProviderRegistry", () => {
  test("reports provider status from the profile without exposing secrets, and builds the fallback chain", () => {
    const home = tempDir("nako-reg-");
    writeFileSync(join(home, ".env"), "OPENROUTER_API_KEY=sk-or-secret-value\n");
    mkdirSync(join(home, "claude-logins", "a"), { recursive: true });
    writeFileSync(join(home, "claude-logins", "a", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-secret", refreshToken: "rt-secret", expiresAt: 4_000_000_000_000 } }));
    const auth = new AuthLoader({ profileHome: home, env: {}, agyCommand: null });
    const registry = new ProviderRegistry({
      auth,
      config: {
        model: { provider: "claude-subscription-directsdk-experimental", default: "claude-opus-5-5[1m]", base_url: "process://claude-subscription-directsdk-experimental" },
        fallback_model: { provider: "openrouter", model: "anthropic/claude-sonnet-5" },
      },
    });

    const status = registry.status();
    const byId = Object.fromEntries(status.map((s) => [s.id, s]));
    expect(byId["claude-subscription"]).toMatchObject({ configured: true, authKind: "oauth", refreshable: true, expiresAt: 4_000_000_000_000 });
    expect(byId["claude-subscription"]!.models.map((m) => m.id)).toContain("claude-opus-5-5");
    expect(byId.openrouter).toMatchObject({ configured: true, authKind: "api-key", source: "env:OPENROUTER_API_KEY" });
    expect(byId.anthropic!.configured).toBe(false);
    expect(byId["openai-codex"]!.configured).toBe(false);
    expect(byId.antigravity!.configured).toBe(false);
    const serialized = JSON.stringify(status);
    for (const secret of ["sk-or-secret-value", "sk-ant-oat-secret", "rt-secret"]) expect(serialized).not.toContain(secret);

    expect(registry.routes().map((r) => [r.provider, r.model, r.client.id])).toEqual([
      ["claude-subscription", "claude-opus-5-5[1m]", "claude-subscription"],
      ["openrouter", "anthropic/claude-sonnet-5", "openrouter"],
    ]);
  });
});
