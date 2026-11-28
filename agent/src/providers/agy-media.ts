import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ContentPart } from "./types.ts";

type Image = Extract<ContentPart, { type: "image" }>;

function updateEvent(update: { sessionUpdate: string; content?: { type: string; text: string } }) {
  const kind = update.sessionUpdate;
  if (kind === "tool_call" || kind === "tool_call_update") {
    throw new Error("Antigravity attempted a native tool during image inference");
  }
  if (update.content?.type === "text" && (kind === "agent_message_chunk" || kind === "agent_thought_chunk")) {
    return { event: "step_update", step_update: { [kind === "agent_message_chunk" ? "text_delta" : "thinking_delta"]: update.content.text } };
  }
  return null;
}

/** ACP accepts native images. The CLI's stream-json input accepts only text blocks. */
export async function* agyMedia(
  command: string[], cwd: string, env: Record<string, string | undefined>, model: string,
  prompt: string, images: Image[], signal: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
  signal.throwIfAborted();
  const proc = Bun.spawn([...command, "acp"], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const lines = createInterface({ input: Readable.from(proc.stdout as AsyncIterable<Uint8Array>), crlfDelay: Infinity });
  const stop = () => { proc.kill(); lines.close(); };
  signal.addEventListener("abort", stop, { once: true });
  let sessionId = "";
  const send = (id: number, method: string, params: unknown) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const submit = () => send(4, "session/prompt", { sessionId, prompt: [
    { type: "text", text: prompt }, ...images.map(i => ({ type: "image", mimeType: i.mimeType, data: i.base64 })),
  ] });
  try {
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    for await (const line of lines) {
      signal.throwIfAborted();
      const frame = JSON.parse(line);
      if (frame.method === "session/update") {
        const event = updateEvent(frame.params.update);
        if (event) yield event;
      } else if (frame.method && frame.id !== undefined) {
        // Inference only. The client grants no terminal, filesystem or tool permissions.
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Client capability unavailable" } }) + "\n");
      } else if (frame.error) {
        throw new Error(`Antigravity image request failed: ${frame.error.message}`);
      } else if (frame.id === 1) {
        if (!frame.result?.agentCapabilities?.promptCapabilities?.image) throw new Error("Antigravity CLI lacks image support");
        send(2, "session/new", { cwd, mcpServers: [] });
      } else if (frame.id === 2) {
        sessionId = frame.result.sessionId;
        if (model && model !== frame.result.models?.currentModelId) send(3, "session/set_model", { sessionId, modelId: model });
        else submit();
      } else if (frame.id === 3) {
        submit();
      } else if (frame.id === 4) {
        const { stopReason, usage } = frame.result;
        if (stopReason !== "end_turn") throw new Error(`Antigravity image request ended: ${stopReason}`);
        yield { event: "result", result: { status: "SUCCESS", usage: usage && {
          input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, thinking_tokens: usage.thoughtTokens,
          cache_read_tokens: usage.cachedReadTokens,
        } } };
        return;
      }
    }
    signal.throwIfAborted();
    throw new Error("Antigravity image session closed without a response");
  } finally {
    signal.removeEventListener("abort", stop);
    proc.stdin.end();
    stop();
    await proc.exited;
  }
}
