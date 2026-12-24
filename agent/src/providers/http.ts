/** Shared HTTP plumbing for provider clients: typed errors and an SSE reader. */

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfterSeconds: number | null;

  constructor(provider: string, status: number, body: string, retryAfterSeconds: number | null = null) {
    super(`${provider} request failed with HTTP ${status}: ${body.slice(0, 500)}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** A local transport can clip a request before the provider sees it. */
export class PromptByteLimitError extends Error {
  constructor(provider: string, readonly limitBytes: number, actualBytes: number) {
    super(`${provider} prompt is ${actualBytes} UTF-8 bytes; its safe input limit is ${limitBytes} bytes`);
    this.name = "PromptByteLimitError";
  }
}

export function isContextOverflow(error: unknown): boolean {
  if (error instanceof PromptByteLimitError) return true;
  return error instanceof ProviderHttpError && (error.status === 400 || error.status === 413)
    && /context_length_exceeded|exceeds (?:the |this model.s )?context window|maximum context length|prompt is too long/i.test(error.body);
}

export function isProviderServerError(error: unknown): boolean {
  return error instanceof ProviderHttpError && error.status >= 500;
}

/** True for failures worth retrying on another route: rate limits, overload, 5xx, and network errors. */
export function isRetryableProviderError(error: unknown): boolean {
  if (error instanceof ProviderHttpError) {
    return error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof DOMException && error.name === "AbortError") return false;
  // fetch() rejects with TypeError on connection failures.
  return error instanceof TypeError;
}

function retryAfter(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  return Number.isFinite(secs) ? secs : null;
}

/** POSTs JSON and returns the response, throwing ProviderHttpError on a non-2xx status. */
export async function postJson(
  fetchImpl: FetchLike,
  provider: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    throw new ProviderHttpError(provider, res.status, await res.text().catch(() => ""), retryAfter(res));
  }
  return res;
}

export type SseMessage = { event: string; data: string };

/** Parses a text/event-stream body into messages. Comment and keep-alive lines are skipped. */
export async function* readSse(body: ReadableStream<Uint8Array> | null): AsyncGenerator<SseMessage> {
  if (!body) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];

  const flush = (): SseMessage | null => {
    if (data.length === 0) {
      event = "";
      return null;
    }
    const msg = { event: event || "message", data: data.join("\n") };
    event = "";
    data = [];
    return msg;
  };

  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line === "") {
        const msg = flush();
        if (msg) yield msg;
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      nl = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split(/\r?\n/)) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
    }
  }
  const last = flush();
  if (last) yield last;
}

export function parseJsonObject(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function messageText(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("");
}
