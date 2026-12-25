/** Runs provider-cases.json through the TypeScript clients against a local server. Prints the request each sends and the events it reads. */
import "./offline.ts";
import { AnthropicClient } from "../../agent/src/providers/anthropic.ts";
import { GeminiClient } from "../../agent/src/providers/gemini.ts";
import { OpenAIChatClient, OpenAIResponsesClient } from "../../agent/src/providers/openai.ts";
const cases = await Bun.file(import.meta.dir + "/provider-cases.json").json();
const KEEP = ["authorization", "x-api-key", "x-goog-api-key", "anthropic-version", "anthropic-beta", "originator", "session_id", "http-referer", "x-title", "content-type"];
for (const c of cases) {
  let sent: unknown = null;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    sent = [req.method, url.pathname + url.search, Object.fromEntries(KEEP.flatMap(k => req.headers.has(k) ? [[k, req.headers.get(k)]] : [])), await req.json()];
    return new Response(c.reply, { status: c.status ?? 200, headers: { "content-type": "text/event-stream", ...(c.headers ?? {}) } });
  } });
  const shared = { baseUrl: `http://127.0.0.1:${server.port}`, credentials: { get: async () => ({ kind: "api-key" as const, apiKey: "k", source: "test" }) } };
  const client = c.kind === "anthropic" ? new AnthropicClient(shared) : c.kind === "gemini" ? new GeminiClient(shared)
    : c.kind === "chat" ? new OpenAIChatClient({ id: c.id ?? "openai", ...shared, ...(c.id === "openrouter" ? { headers: { "HTTP-Referer": "https://portal.nakode.moe", "X-Title": "Nako" } } : {}) }) : new OpenAIResponsesClient({ codex: c.kind === "codex", ...shared });
  const events: unknown[] = [];
  let error: unknown = null;
  try { for await (const e of client.stream(c.request)) events.push(e); }
  catch (e: any) { error = [e.name === "ProviderHttpError" ? e.status : 0, e.message, e.retryAfterSeconds ?? null]; }
  console.log(JSON.stringify([c.name, sent, events, error]));
  await server.stop(true);
}
process.exit(0);
