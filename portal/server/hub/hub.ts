/**
 * The portal as a messaging platform, as Python's `Hub` (portal/dashboard/portal/hub.py) runs it.
 * This slice: browser sockets, which chat each one shows, broadcasts, status frames and the
 * floating sticker. The backend is the gateway on the other end of the link, reached through
 * `AgentCall`.
 */
import { PyValueError } from "../pyjson.ts";
import { PyFloat, pyEq, pyJson, pyTruthy } from "../store/python.ts";
import { FROM_THREAD_PREVIEW, openedMessages, progressView, requestView } from "../transcript/transcript.ts";
import { PyCrash, get, item, mustStr, pyLen, pyStrip, truthy } from "../transcript/py.ts";
import type { AgentCall, Alert, ChatStatus, Frame, HubClient, HubRequest, Json, LiveMessage, LiveTool, QueuedMessage, StatusFrame, StickerFrame } from "./api.ts";

export const WORKING = "working";
export const NEEDS_YOU = "needs you";
export const DONE = "done";
export const FAILED = "failed";
export const SEND_TIMEOUT = 5;
export const SEND_CONCURRENCY = 32;
/** The thread cron posts and other deliveries to `portal` land in, like a bot's DM elsewhere. */
export const INBOX = "inbox";
export const CHANNELS = new Set([INBOX]);

/** A backend answer as plain objects: the link parses dicts into Maps, the transcript steps spread rows. */
function plain(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

/** `isinstance(value, (int, float))`, where a bool is an int too. */
const isNumber = (value: unknown) => typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || value instanceof PyFloat;
const numeric = (value: unknown) => (value instanceof PyFloat ? value.value : Number(value));
/** `x or fallback` */
const or = (value: unknown, fallback: unknown) => (truthy(value) ? value : fallback);
/** `x in CHANNELS`: a list or dict can't be hashed. */
function inChannels(value: unknown) {
  if (Array.isArray(value) || value instanceof Map || (typeof value === "object" && value !== null && !(value instanceof PyFloat))) throw new PyCrash("unhashable type");
  return typeof value === "string" && CHANNELS.has(value);
}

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
  readonly requests = new Map<string, HubRequest>();
  readonly running = new Set<string>();
  /** Each chat's title as last listed or opened (whatever the backend gave: usually a str). */
  readonly titles = new Map<string, unknown>();
  /** The Notifications chats the last listing found; null until the first listing. */
  inboxes: Set<string> | null = null;
  /** What a running turn has shown so far, so a chat opened mid-turn picks up the live view. */
  readonly progress = new Map<string, { messages: Map<string, LiveMessage>; tools: Map<string, LiveTool> }>();
  /** User messages accepted while a turn runs and still waiting in the agent's steering queue. */
  readonly queued = new Map<string, QueuedMessage[]>();
  /** Whether a gateway is there to run turns. The server's link keeps this. */
  connected = true;
  hermesBuild: Json = null;
  /** Whether a finished turn gets Nako's sign-off line (Settings; the server keeps it). */
  signOffOn = true;
  /** chat -> [session, monotonic expiry] for a running turn. */
  readonly turnSessions = new Map<string, [string, number]>();
  /** Chats whose next turn started from a /command and may rotate their session mid-turn. */
  readonly commandTurns = new Set<string>();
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

  // Sessions

  async searchSessions(query: unknown) {
    if (pyLen(pyStrip(mustStr(query))) < 2) return [];
    return this.backend("search_sessions", query);
  }

  async sessions() {
    const rows: Record<string, unknown>[] = [];
    const inboxes = new Set<string>();
    for (const row of listOf(await this.backend("sessions"))) {
      const session = item(row, "id") as string;
      this.titles.set(session, or(get(row, "title"), ""));
      const chat = get(row, "chat_id");
      if (inChannels(chat)) inboxes.add(session);
      rows.push({
        id: session,
        // The thread the chat is; a group holds it by this (see Store.chat_groups).
        chat,
        title: or(get(row, "title"), or(get(row, "preview"), "untitled")),
        preview: mustStr(or(get(row, "preview"), "")).replace(FROM_THREAD_PREVIEW, ""),
        started_at: or(get(row, "started_at"), 0),
        message_count: or(get(row, "message_count"), 0),
        source: "portal",
        // The thread posts to `portal` land in; the sidebar keeps it on top.
        notifications: chat === INBOX,
        pinned: truthy(get(row, "pinned")),
        status: this.status.get(session) ?? null,
        // A turn ended here while you weren't looking; opening the chat clears it.
        finished: this.unread.has(session),
      });
    }
    this.inboxes = inboxes;
    return rows;
  }

  /** Changing a chat is for portal threads; a session from elsewhere is only read here. */
  async portalOnly(session: string) {
    if ((await this.backend("chat_of", session)) === null) throw new PyValueError("This chat isn't a portal thread, so it can only be read here");
  }

  async archived() {
    return listOf(await this.backend("archived_sessions")).map((row) => ({
      id: item(row, "id"),
      title: or(get(row, "title"), or(get(row, "preview"), "untitled")),
      started_at: or(get(row, "started_at"), 0),
    }));
  }

  /**
   * A chat's transcript and where it stands. `results`: keep the start of each tool call's result
   * on its row. `cache=false` leaves the interactive transcript cache undisturbed.
   */
  async open(session: string, results = false, cache = true) {
    const thread = plain(cache ? await this.backend("thread", session) : await this.backend("thread", session, false));
    if (thread === null || thread === undefined) throw new PyValueError("No such chat");
    const title = or(get(thread, "title"), "");
    const messages = item(thread, "messages");
    if (!Array.isArray(messages)) throw new PyCrash("messages must be a list");
    let lastActive: unknown = null;
    for (const m of messages) {
      const stamp = get(m, "timestamp");
      if (isNumber(stamp) && (lastActive === null || numeric(stamp) > numeric(lastActive))) lastActive = stamp;
    }
    const posts = this.inboxes !== null ? this.inboxes.has(session) : inChannels(await this.backend("chat_of", session));
    const shown = openedMessages(messages, { posts, results });
    // Hermes names a chat after its first exchange; a list fetched before that still says untitled.
    const renamed = this.titles.has(session) && !pyEq(this.titles.get(session), title);
    this.titles.set(session, title);
    if (renamed) await this.broadcast({ kind: "sessions.changed" });
    const progress = this.progress.get(session);
    return {
      session,
      // Where it came in; anything but the portal opens read-only.
      source: or(get(thread, "source"), "portal"),
      title: this.titles.get(session),
      messages: shown,
      queued: [...(this.queued.get(session) ?? [])],
      running: this.running.has(session),
      ...(this.running.has(session) && progress ? { live: progressView(progress) } : {}),
      status: this.status.get(session) ?? null,
      requests: [...this.requests.values()].filter((r) => r.session === session).map(requestView),
      gateway: this.connected,
      last_active: lastActive,
    };
  }

  async archive(session: string, archived: unknown = true) {
    await this.portalOnly(session);
    const chat = pyTruthy(archived) ? await this.backend("chat_of", session) : null;
    if (chat === INBOX) throw new PyValueError("The Notifications chat can't be archived");
    await this.backend("set_archived", session, archived);
    if (pyTruthy(archived) && this.unread.has(session)) {
      // Archiving a finished chat you never opened puts it away: it stops counting as unread.
      this.unread.delete(session);
      if (this.status.has(session)) await this.broadcast(this.statusFrame(session));
    }
    await this.broadcast({ kind: "sessions.changed" });
    return { ok: true as const };
  }

  async rename(session: string, title: unknown) {
    await this.portalOnly(session);
    await this.backend("set_title", session, title);
    this.titles.set(session, title);
    await this.broadcast({ kind: "sessions.changed" });
    return { ok: true as const };
  }

  async pin(session: string, pinned: unknown) {
    await this.portalOnly(session);
    await this.backend("set_pinned", session, pinned);
    await this.broadcast({ kind: "sessions.changed" });
  }
}

/** `for row in rows` over a backend list. */
function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new PyCrash("not a list");
  return value;
}
