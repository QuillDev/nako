/**
 * The portal as a messaging platform, as Python's `Hub` (portal/dashboard/portal/hub.py) runs it.
 * This slice: browser sockets, which chat each one shows, broadcasts, status frames and the
 * floating sticker. The backend is the gateway on the other end of the link, reached through
 * `AgentCall`.
 */
import { pyJson, pyTruthy } from "../store/python.ts";
import type { AgentCall, Alert, ChatStatus, Frame, HubClient, StatusFrame, StickerFrame } from "./api.ts";

export const WORKING = "working";
export const NEEDS_YOU = "needs you";
export const DONE = "done";
export const FAILED = "failed";
export const SEND_TIMEOUT = 5;
export const SEND_CONCURRENCY = 32;

/** asyncio.Semaphore: first come, first served. */
class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];
  constructor(size: number) {
    this.#free = size;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

class SendTimeout extends Error {}

function within<T>(work: Promise<T>, seconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeout()), seconds * 1000);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export type HubOptions = {
  alert?: Alert;
  /** Seconds a socket gets to take a frame before it's dropped (SEND_TIMEOUT). */
  sendTimeout?: number;
  warn?: (message: string, error: unknown) => void;
};

export class Hub {
  backend: AgentCall;
  /** alert(session, title, text): a reply finished, a post arrived, or something needs an answer. */
  alert: Alert;
  readonly clients = new Set<HubClient>();
  readonly subscribers = new Map<string, Set<HubClient>>();
  /** The chat each socket shows, and the sockets whose page is on screen and focused. */
  readonly viewing = new Map<HubClient, string>();
  readonly looking = new Set<HubClient>();
  readonly status = new Map<string, ChatStatus>();
  /** Chats whose last turn ended while nobody had them open; opening one clears it. */
  readonly unread = new Set<string>();
  /** The last sticker frame sent, so one goes out only when what she shows changes. */
  shownSticker: StickerFrame | null = null;
  /** Fire-and-forget work in flight (Python's `_tasks`). */
  readonly tasks = new Set<Promise<void>>();
  readonly #slots = new Slots(SEND_CONCURRENCY);
  readonly #sendTimeout: number;
  readonly #warn: (message: string, error: unknown) => void;

  constructor(backend: AgentCall, options: HubOptions = {}) {
    this.backend = backend;
    this.alert = options.alert ?? (() => {});
    this.#sendTimeout = options.sendTimeout ?? SEND_TIMEOUT;
    this.#warn = options.warn ?? ((message, error) => console.warn(message, error));
  }

  /** asyncio's create_task: the work starts once the caller yields, not inside the call. */
  spawn(work: () => Promise<void>) {
    const task = Promise.resolve().then(work).catch((error) => this.#warn("portal: background task failed:", error));
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
  }

  /**
   * An alert for every surface: web push (via `alert`) and every live socket. Nothing goes out
   * while the chat is open in front of you on some device.
   */
  notify(session: string, title: string, text: string) {
    if (this.seen(session)) return;
    this.alert(session, title, text);
    this.spawn(() => this.broadcast({ kind: "alert", title, body: text, session }));
  }

  // Clients (browser tabs)

  join(client: HubClient) {
    this.clients.add(client);
  }

  leave(client: HubClient) {
    this.clients.delete(client);
    this.viewing.delete(client);
    this.looking.delete(client);
    for (const [session, watchers] of [...this.subscribers]) {
      watchers.delete(client);
      if (!watchers.size) this.subscribers.delete(session);
    }
  }

  /** The chat a socket shows now. It hears that chat's live events and no longer the last one's. */
  watch(client: HubClient, session: string | null) {
    const shown = this.viewing.get(client);
    this.viewing.delete(client);
    if (shown !== undefined) {
      const watchers = this.subscribers.get(shown);
      watchers?.delete(client);
      if (!watchers?.size) this.subscribers.delete(shown);
    }
    if (session === null) return;
    let watchers = this.subscribers.get(session);
    if (!watchers) this.subscribers.set(session, (watchers = new Set()));
    watchers.add(client);
    this.viewing.set(client, session);
    this.read(session);
  }

  /** The page on this socket came on screen and into focus, or left it. */
  look(client: HubClient, looking: boolean) {
    if (looking) {
      this.looking.add(client);
      this.read(this.viewing.get(client));
    } else {
      this.looking.delete(client);
    }
  }

  seen(session: string | null | undefined) {
    for (const client of this.looking) if (this.viewing.get(client) === session) return true;
    return false;
  }

  async send(clients: Iterable<HubClient>, message: Frame) {
    const targets = [...clients];
    if (!targets.length) return;
    const raw = pyJson(message);
    await Promise.all(targets.map((client) => this.#slots.run(async () => {
      try {
        await within(client.sendText(raw), this.#sendTimeout);
      } catch {
        // One broken browser must not block broadcasts to the others.
        this.leave(client);
      }
    })));
  }

  async broadcast(message: Frame) {
    await this.send(this.clients, message);
    if (message.kind === "status") {
      const sticker = this.sticker();
      const shown = this.shownSticker;
      if (!shown || shown.mood !== sticker.mood || shown.working !== sticker.working || shown.finished !== sticker.finished) {
        this.shownSticker = sticker;
        await this.broadcast(sticker);
      }
    }
  }

  /** What the floating Nako shows on every app: her mood, chats working and chats finished unseen. */
  sticker(): StickerFrame {
    const statuses = [...this.status.values()];
    const mood = statuses.includes(NEEDS_YOU) ? "needs-you" : statuses.includes(WORKING) ? "working" : "idle";
    const working = statuses.filter((status) => status === WORKING).length;
    const finished = [...this.status.keys()].filter((session) => this.unread.has(session)).length;
    return { kind: "sticker", mood, working, finished };
  }

  statusFrame(session: string): StatusFrame {
    return { kind: "status", session, status: this.status.get(session)!, unread: this.unread.has(session) };
  }

  /** Every chat's status as it stands, for a socket that just joined. */
  statusFrames() {
    return [...this.status.keys()].map((session) => this.statusFrame(session));
  }

  /** The chat came in front of you: a turn that ended unseen there is seen now. */
  read(session: string | null | undefined) {
    if (session === null || session === undefined || !this.unread.has(session) || !this.seen(session)) return;
    this.unread.delete(session);
    if (this.status.has(session)) this.spawn(() => this.broadcast(this.statusFrame(session)));
  }

  async setStatus(session: string, status: ChatStatus, archived: boolean | null = null) {
    // An archived chat is out of sight on purpose, so a turn ending there isn't waiting on you.
    let unread = false;
    if ((status === DONE || status === FAILED) && !this.seen(session)) {
      unread = !(archived === null ? pyTruthy(await this.backend("is_archived", session)) : archived);
    }
    if (this.status.get(session) === status && this.unread.has(session) === unread) return;
    this.status.set(session, status);
    if (unread) this.unread.add(session);
    else this.unread.delete(session);
    await this.broadcast(this.statusFrame(session));
  }
}
