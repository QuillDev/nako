import { randomUUID } from "node:crypto";
import { z } from "zod";

export const CALL_TIMEOUT_MS = 180_000;
type Method = (...args: never[]) => unknown;

/** A refusal the person should read ("value" on the wire). */
export class ValueError extends Error {
  override name = "ValueError";
}

/** The link is down ("connection" on the wire). */
export class LinkConnectionError extends Error {
  override name = "ConnectionError";
}

const FrameSchema = z.looseObject({
  id: z.unknown().optional(),
  call: z.string().optional(),
  args: z.array(z.unknown()).nullish(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  type: z.string().optional(),
});

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> | undefined };

/** One open link: calls the other side's methods and answers its calls, until it closes. */
export class Peer {
  readonly #send: (frame: string) => void;
  readonly #methods: Record<string, Method>;
  readonly #pending = new Map<string, Pending>();
  readonly #timeoutMs: number | null;
  #closed = false;

  constructor(send: (frame: string) => void, methods: Record<string, Method>, timeoutMs: number | null = CALL_TIMEOUT_MS) {
    this.#send = send;
    this.#methods = methods;
    this.#timeoutMs = timeoutMs;
  }

  call(method: string, ...args: unknown[]): Promise<unknown> {
    if (this.#closed) return Promise.reject(new LinkConnectionError("the link closed"));
    const id = randomUUID().replaceAll("-", "").slice(0, 16);
    return new Promise((resolvePromise, reject) => {
      const timer = this.#timeoutMs === null ? undefined : setTimeout(() => {
        this.#pending.delete(id);
        reject(new LinkConnectionError(`${method} timed out`));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        this.#send(JSON.stringify({ id, call: method, args }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new LinkConnectionError("the link closed"));
      }
    });
  }

  receive(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const frame = FrameSchema.safeParse(parsed);
    if (!frame.success) return;
    if (frame.data.call !== undefined) {
      void this.#answer(frame.data.id, frame.data.call, frame.data.args ?? []);
      return;
    }
    const id = typeof frame.data.id === "string" ? frame.data.id : null;
    const pending = id === null ? undefined : this.#pending.get(id);
    if (!pending || id === null) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if ("error" in frame.data) {
      const message = String(frame.data.error ?? "") || "the other side failed";
      const kind = frame.data.type;
      pending.reject(kind === "value" ? new ValueError(message) : kind === "connection" ? new LinkConnectionError(message) : new Error(message));
    } else {
      pending.resolve(frame.data.result ?? null);
    }
  }

  async #answer(id: unknown, call: string, args: unknown[]): Promise<void> {
    let reply: Record<string, unknown>;
    try {
      const method = Object.hasOwn(this.#methods, call) ? this.#methods[call] : undefined;
      if (!method) throw new ValueError(`no such call: ${call}`);
      const result = await (method as (...a: unknown[]) => unknown)(...args);
      reply = { id, result: result === undefined ? null : result };
    } catch (error) {
      const kind = error instanceof ValueError ? "value" : error instanceof LinkConnectionError ? "connection" : "other";
      if (kind === "other") console.error(`portal: link call ${call} failed`, error);
      reply = { id, error: error instanceof Error ? error.message : String(error), type: kind };
    }
    if (this.#closed) return;
    try {
      this.#send(JSON.stringify(reply));
    } catch {
      // The link closed while answering; the other side already failed the call.
    }
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new LinkConnectionError("the link closed"));
    }
    this.#pending.clear();
  }
}
