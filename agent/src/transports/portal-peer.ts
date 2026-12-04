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

/** A frame as the peer acts on it: a call to answer, the answer to one of its own calls, or one
 * the reader choked on, which ends the link. */
export type ReadFrame =
  | { kind: "call"; id: unknown; call: string; args: unknown }
  | { kind: "answer"; id: unknown; result: unknown; error?: { message: string; type: unknown } }
  | { kind: "broken" };

export type ErrorKind = "value" | "connection" | "other";

/** How one end reads, runs and writes frames. The agent's end takes the defaults; the portal
 * server's end (`portal/server/hub/link.ts`) passes the Python server's, so the frames it writes,
 * drops and refuses are the ones Python did. */
export type PeerOptions = {
  encode?: (frame: Record<string, unknown>) => string;
  /** The frame this text holds, or null to drop it. */
  read?: (text: string) => ReadFrame | null;
  /** Runs one of this end's methods with the `args` the frame carried. */
  invoke?: (method: Method, name: string, args: unknown) => unknown;
  /** Which kind of failure an error from one of this end's methods is sent back as. */
  errorKind?: (error: unknown) => ErrorKind;
  newId?: () => string;
  /** What a call that ran out of time fails with. */
  timedOut?: (method: string) => Error;
  /** The reader choked on a frame: the link is over, and the owner drops the socket. */
  onBroken?: () => void;
  /** Answers a call this end has no method for, instead of refusing it. */
  forward?: (call: string, args: unknown[]) => unknown;
};

function readJson(text: string): ReadFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const frame = FrameSchema.safeParse(parsed);
  if (!frame.success) return null;
  if (frame.data.call !== undefined) return { kind: "call", id: frame.data.id, call: frame.data.call, args: frame.data.args ?? [] };
  if (!("error" in frame.data)) return { kind: "answer", id: frame.data.id, result: frame.data.result ?? null };
  const message = String(frame.data.error ?? "") || "the other side failed";
  return { kind: "answer", id: frame.data.id, result: null, error: { message, type: frame.data.type } };
}

const errorKind = (error: unknown): ErrorKind => (error instanceof ValueError ? "value" : error instanceof LinkConnectionError ? "connection" : "other");
const invoke = (method: Method, _name: string, args: unknown) => (method as (...a: unknown[]) => unknown)(...(args as unknown[]));

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> | undefined };

/** One open link: calls the other side's methods and answers its calls, until it closes. A call is
 * `{id, call, args}`, its answer `{id, result}` or `{id, error, type}` where `type` is "value",
 * "connection" or "other". The agent dialling in and the portal server it dials both use this. */
export class Peer {
  readonly #send: (frame: string) => void;
  readonly #methods: Record<string, Method>;
  readonly #pending = new Map<string, Pending>();
  readonly #timeoutMs: number | null;
  readonly #options: PeerOptions;
  #closed = false;

  constructor(send: (frame: string) => void, methods: Record<string, Method>, timeoutMs: number | null = CALL_TIMEOUT_MS, options: PeerOptions = {}) {
    this.#send = send;
    this.#methods = methods;
    this.#timeoutMs = timeoutMs;
    this.#options = options;
  }

  #encode(frame: Record<string, unknown>) {
    return (this.#options.encode ?? JSON.stringify)(frame);
  }

  call(method: string, ...args: unknown[]): Promise<unknown> {
    if (this.#closed) return Promise.reject(new LinkConnectionError("the link closed"));
    const id = this.#options.newId ? this.#options.newId() : randomUUID().replaceAll("-", "").slice(0, 16);
    return new Promise((resolvePromise, reject) => {
      const timer = this.#timeoutMs === null ? undefined : setTimeout(() => {
        this.#pending.delete(id);
        reject(this.#options.timedOut ? this.#options.timedOut(method) : new LinkConnectionError(`${method} timed out`));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        this.#send(this.#encode({ id, call: method, args }));
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new LinkConnectionError("the link closed"));
      }
    });
  }

  receive(data: string): void {
    if (this.#closed) return;
    const frame = (this.#options.read ?? readJson)(data);
    if (frame === null) return;
    if (frame.kind === "broken") {
      this.close();
      this.#options.onBroken?.();
      return;
    }
    if (frame.kind === "call") {
      void this.#answer(frame.id, frame.call, frame.args);
      return;
    }
    const id = typeof frame.id === "string" ? frame.id : null;
    const pending = id === null ? undefined : this.#pending.get(id);
    if (!pending || id === null) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (frame.error) {
      const { message, type } = frame.error;
      pending.reject(type === "value" ? new ValueError(message) : type === "connection" ? new LinkConnectionError(message) : new Error(message));
    } else {
      pending.resolve(frame.result);
    }
  }

  async #answer(id: unknown, call: string, args: unknown): Promise<void> {
    let reply: Record<string, unknown>;
    try {
      const method = Object.hasOwn(this.#methods, call) ? this.#methods[call] : undefined;
      const forward = this.#options.forward;
      if (!method && !forward) throw new ValueError(`no such call: ${call}`);
      const result = method ? await (this.#options.invoke ?? invoke)(method, call, args) : await forward?.(call, args as unknown[]);
      reply = { id, result: result === undefined ? null : result };
    } catch (error) {
      const kind = (this.#options.errorKind ?? errorKind)(error);
      if (kind === "other") console.error(`portal: link call ${call} failed`, error);
      reply = { id, error: error instanceof Error ? error.message : String(error), type: kind };
    }
    if (this.#closed) return;
    try {
      this.#send(this.#encode(reply));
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
