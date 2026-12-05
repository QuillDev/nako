/**
 * The portal as a messaging platform, as Python's `Hub` (portal/dashboard/portal/hub.py) runs it.
 * This slice: browser sockets, which chat each one shows, broadcasts, status frames and the
 * floating sticker. The backend is the gateway on the other end of the link, reached through
 * `AgentCall`.
 */
import { PyValueError } from "../pyjson.ts";
import { PyFloat, pyEq, pyJson, pyStr, pyTruthy } from "../store/python.ts";
import { FROM_THREAD_PREVIEW, SESSION_ID, fromThreadLine, preview, processLabel, progressView, requestView, splitSignOff } from "../transcript/transcript.ts";
import { PyCrash, get, isMapping, item, mustStr, pyLen, pyStrip, truthy } from "../transcript/py.ts";
import { pyFloatOf } from "../voice/voice.ts";
import type { AgentCall, Alert, ChatStatus, Frame, HubClient, HubRequest, Json, LiveMessage, LiveTool, McpWrite, QueuedMessage, StatusFrame, StickerFrame, Upload } from "./api.ts";

export const WORKING = "working";
export const NEEDS_YOU = "needs you";
export const DONE = "done";
export const FAILED = "failed";
export const SEND_TIMEOUT = 5;
export const SEND_CONCURRENCY = 32;
/** The thread cron posts and other deliveries to `portal` land in, like a bot's DM elsewhere. */
export const INBOX = "inbox";
export const CHANNELS = new Set([INBOX]);
export const MAX_FILE = 25 * 1024 * 1024;
/** Seconds a running turn's chat -> session lookup is trusted before asking the gateway again. */
export const TURN_SESSION_TTL = 2.0;
/** A post outside a turn is mirrored into the transcript just after the send returns. */
export const MIRROR_SETTLE = 1.0;

/** A backend answer as plain objects: the link parses dicts into Maps, the transcript steps spread rows. */
function plain(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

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
  /** time.time() and time.monotonic(), in seconds. */
  now?: () => number;
  monotonic?: () => number;
  /** uuid.uuid4().hex */
  uuid?: () => string;
  /** Seconds a post outside a turn waits for its mirrored row (MIRROR_SETTLE). */
  mirrorSettle?: number;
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
  /** The thread each chat's running turn started in, commands included, so a handoff mid-turn is seen. */
  readonly startedIn = new Map<string, string>();
  /** The last sticker frame sent, so one goes out only when what she shows changes. */
  shownSticker: StickerFrame | null = null;
  /** Fire-and-forget work in flight (Python's `_tasks`). */
  readonly tasks = new Set<Promise<void>>();
  readonly #slots = new Slots(SEND_CONCURRENCY);
  readonly #sendTimeout: number;
  readonly #warn: (message: string, error: unknown) => void;
  readonly #now: () => number;
  readonly #monotonic: () => number;
  readonly #uuid: () => string;
  readonly #mirrorSettle: number;
  /** Each running chat's last streamed reply, for the turn's alert and sign-off. */
  readonly lastText = new Map<string, unknown>();
  /** Cached provider/model lists from the gateway, cleared when providers, profile or gateway change. */
  readonly #modelsCache = new Map<string, unknown>();
  readonly #modelsLocks = new Map<string, Slots>();
  #modelsGen = 0;
  #turnEpoch = 0;
  readonly #turnTouched = new Map<string, number>();

  get turnEpoch() {
    return this.#turnEpoch;
  }

  #touchTurn(session: string) {
    this.#turnTouched.set(session, ++this.#turnEpoch);
  }

  constructor(backend: AgentCall, options: HubOptions = {}) {
    this.backend = backend;
    this.alert = options.alert ?? (() => {});
    this.#sendTimeout = options.sendTimeout ?? SEND_TIMEOUT;
    this.#warn = options.warn ?? ((message, error) => console.warn(message, error));
    this.#now = options.now ?? (() => Date.now() / 1000);
    this.#monotonic = options.monotonic ?? (() => performance.now() / 1000);
    this.#uuid = options.uuid ?? (() => crypto.randomUUID().replaceAll("-", ""));
    this.#mirrorSettle = options.mirrorSettle ?? MIRROR_SETTLE;
  }

  /**
   * asyncio's create_task: the work starts on the event loop's next turn, after the caller has run
   * on to its next real wait. A microtask would start it sooner: a turn's sign-off would ask the
   * agent for the thread before the link answered the agent's `turn_finished`, the other way round.
   */
  spawn(work: () => Promise<void>) {
    const task = new Promise<void>((resolve) => setImmediate(resolve)).then(work).catch((error) => this.#warn("portal: background task failed:", error));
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

  async sendFrames(clients: Iterable<HubClient>, message: Frame) {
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
    await this.sendFrames(this.clients, message);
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

  async openPage(session: string, before: number | null = null, since: number | null = null) {
    const thread = plain(await this.backend("thread_page", session, before, since));
    if (!thread) throw new PyValueError("No such chat");
    const movedTo = get(thread, "moved_to");
    const opened = await this.openedState(movedTo ? String(movedTo) : session, or(get(thread, "title"), ""), get(thread, "source"), item(thread, "messages") as unknown[], get(thread, "last_active"));
    const next = get(thread, "next");
    const refreshFrom = get(thread, "refreshFrom");
    return { ...opened, start: 0, cursor: Number(item(thread, "cursor")),
      ...(next ? { next: Number(next) } : {}), ...(refreshFrom ? { refreshFrom: Number(refreshFrom) } : {}),
      ...(movedTo ? { moved_to: String(movedTo) } : {}) };
  }

  async threadStatus(session: string, last: number, tools: number) {
    const thread = plain(await this.backend("thread_status", session, last, tools));
    if (!thread) throw new PyValueError("No such chat");
    return this.openedState(session, get(thread, "title"), get(thread, "source"), item(thread, "messages") as unknown[], get(thread, "last_active"));
  }

  private async openedState(session: string, title: unknown, source: unknown, shown: unknown[], lastActive: unknown) {
    // Hermes names a chat after its first exchange; a list fetched before that still says untitled.
    const renamed = this.titles.has(session) && !pyEq(this.titles.get(session), title);
    this.titles.set(session, title);
    if (renamed) await this.broadcast({ kind: "sessions.changed" });
    const progress = this.progress.get(session);
    return {
      session,
      // Where it came in; anything but the portal opens read-only.
      source: or(source, "portal"),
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

  async publish(session: string, message: Record<string, unknown>) {
    await this.sendFrames(this.subscribers.get(session) ?? [], { session, ...message } as Frame);
  }

  async event(session: string, type: string, payload: unknown = null) {
    await this.publish(session, { kind: "event", type, payload: truthy(payload) ? payload : {} });
  }

  async create(text: unknown, files: Upload[] = [], title: unknown = null, cwd: unknown = null, yolo: unknown = false, archived: unknown = false, sender: unknown = null, model: unknown = null) {
    const chat = this.#uuid().slice(0, 16);
    const session = (truthy(cwd) ? await this.backend("new_thread", chat, title, cwd) : await this.backend("new_thread", chat, title)) as string;
    if (truthy(model)) {
      const selected = await this.setSessionModel(session, model);
      if (truthy(get(selected, "confirmation"))) return { session, ...plainObject(selected) };
    }
    // Work handed off to run out of sight (a review that reports back when done).
    if (truthy(archived)) await this.backend("set_archived", session, true);
    // Thread-scoped, like Shift+Tab in Desktop: approvals stay on everywhere else.
    if (truthy(yolo)) await this.backend("set_yolo", chat);
    const submitted = await this.send(session, text, files, sender);
    await this.broadcast({ kind: "sessions.changed" });
    return { session, ...submitted };
  }

  /** Hand a Desktop chat to the portal: it becomes a portal thread with its history intact. */
  async adopt(session: string) {
    const chat = this.#uuid().slice(0, 16);
    const adopted = await this.backend("adopt", chat, session);
    await this.broadcast({ kind: "sessions.changed" });
    return { session: adopted };
  }

  async chatOf(session: string) {
    const chat = await this.backend("chat_of", session);
    if (chat === null || chat === undefined) throw new PyValueError("This chat isn't a portal thread, so it can't take new messages here");
    return chat;
  }

  /**
   * A message into a thread. `sender`:
   * the thread it came from, when another thread sent it; the person's own messages have none.
   */
  async send(session: string, text: unknown, files: Upload[] = [], sender: unknown = null, clientId: unknown = null): Promise<Record<string, unknown>> {
    files = [...files];
    text = pyStrip(truthy(text) ? pyStr(text) : "");
    if (!text && !files.length) throw new PyValueError("Nothing to send");
    for (const upload of files) if (upload.data.length > MAX_FILE) throw new PyValueError("Files must be under 25 MiB");
    const chat = await this.chatOf(session);
    const command = (text as string).startsWith("/") && !(text as string).startsWith("/skill:");
    // A `/command` stays a command: the gateway only runs one that starts the message.
    if (command) {
      this.commandTurns.add(chat as string);
      this.turnSessions.delete(chat as string);
    }
    let ack: unknown;
    if (sender !== null && !command) {
      if (!SESSION_ID.test(pyStr(sender))) throw new PyValueError("The sending thread's id isn't a session id");
      const title = await this.backend("title_of", pyStr(sender));
      text = fromThreadLine(pyStr(sender), title) + (text as string);
      ack = await this.backend("inbound", chat, text, files, clientId, { type: "thread", id: pyStr(sender) });
    } else if (clientId !== null) {
      ack = await this.backend("inbound", chat, text, files, clientId);
    } else {
      ack = await this.backend("inbound", chat, text, files);
    }
    const delivery = isMapping(ack) ? get(ack, "delivery") : null;
    const acceptedIn = isMapping(ack) ? get(ack, "session") : null;
    if (typeof acceptedIn === "string" && acceptedIn !== session) {
      await this.moveViewers(session, acceptedIn);
      session = acceptedIn;
    }
    if (delivery === "queued") {
      const entry = {
        // `ack.get("id") or client_id or uuid4().hex`: a fresh id only when neither is there.
        id: pyStr(truthy(get(ack, "id")) ? get(ack, "id") : truthy(clientId) ? clientId : this.#uuid()),
        text: pyStr(or(get(ack, "text"), text)),
        timestamp: asFloat(pyFloatOf(or(get(ack, "timestamp"), this.#now()))),
      };
      this.#touchTurn(session);
      this.running.add(session);
      if (!this.progress.has(session)) this.progress.set(session, { messages: new Map(), tools: new Map() });
      let pending = this.queued.get(session);
      if (!pending) this.queued.set(session, (pending = []));
      if (!pending.some((existing) => existing.id === entry.id)) pending.push(entry as QueuedMessage);
      await this.setStatus(session, WORKING);
      await this.event(session, "message.queued", entry);
      return { status: "queued", id: entry.id, timestamp: entry.timestamp };
    }
    if (delivery === "started") {
      this.#touchTurn(session);
      this.running.add(session);
      if (!this.progress.has(session)) this.progress.set(session, { messages: new Map(), tools: new Map() });
      await this.setStatus(session, WORKING);
      const result: Record<string, unknown> = { status: "started", id: pyStr(or(get(ack, "id"), or(clientId, ""))) };
      if (get(ack, "row_id") !== null) result.row_id = get(ack, "row_id");
      if (get(ack, "timestamp") !== null) result.timestamp = get(ack, "timestamp");
      return result;
    }
    if (delivery === "stopped") {
      return { status: "stopped" };
    }
    this.#touchTurn(session);
    await this.setStatus(session, WORKING);
    return { status: "sent" };
  }

  async interrupt(session: string) {
    await this.backend("inbound", await this.chatOf(session), "/stop", []);
    return { ok: true as const };
  }

  async commands() {
    return this.backend("commands");
  }

  /** The chat's background processes, running first, each with a short label for its command. */
  async processes(session: string) {
    const rows = listOf(plain(await this.backend("processes", session))).map((p) => [p, !truthy(item(p, "running")), -numeric(item(p, "started_at"))] as const);
    rows.sort((a, b) => (a[1] !== b[1] ? Number(a[1]) - Number(b[1]) : a[2] - b[2]));
    return rows.map(([p]) => ({ ...(p as Record<string, unknown>), label: processLabel(item(p, "command")) }));
  }

  async processLog(session: string, procId: unknown, lines: unknown = 200) {
    return this.backend("process_log", session, procId, lines);
  }

  invalidateModels() {
    this.#modelsGen += 1;
    this.#modelsCache.clear();
  }

  async cachedModels(key: string, method: "models" | "sign_off_models") {
    const cached = this.#modelsCache.get(key);
    if (cached !== undefined && cached !== null) return cached;
    let lock = this.#modelsLocks.get(key);
    if (!lock) this.#modelsLocks.set(key, (lock = new Slots(1)));
    return lock.run(async () => {
      const again = this.#modelsCache.get(key);
      if (again !== undefined && again !== null) return again;
      const gen = this.#modelsGen;
      const rows = await this.backend(method);
      if (this.#modelsGen === gen) this.#modelsCache.set(key, rows);
      return rows;
    });
  }

  async models() {
    return this.cachedModels("models", "models");
  }

  async signOffModels() {
    return this.cachedModels("sign_off_models", "sign_off_models");
  }

  async sessionModel(session: string) {
    if (!truthy(await this.backend("chat_of", session))) throw new PyValueError("No chat with that id");
    const current = await this.backend("session_model", session);
    if (current === null || current === undefined) throw new PyValueError("model-controls is not enabled");
    return plainObject(current);
  }

  async setSessionModel(session: string, body: unknown): Promise<Record<string, unknown>> {
    if (this.running.has(session)) throw new PyValueError("Wait for this turn to finish");
    const result = await this.backend("set_session_model", session, body);
    if (truthy(get(result, "confirmation"))) return plainObject(result);
    await this.broadcast({ kind: "model.changed", session });
    return this.sessionModel(session);
  }

  /** A `/command` is an ordinary message to the gateway, which runs it and answers in the chat. */
  async command(session: string, text: unknown) {
    const result = await this.send(session, text);
    return { output: null, sent: result.status !== "stopped" };
  }

  // What the gateway does in a thread (called over the link)

  async sessionOf(chat: string) {
    return (await this.backend("session_of", chat)) as string | null;
  }

  /** Follow a mid-turn session rotation (e.g. context compaction) to the new child session. */
  rotateTurn(chat: string, prev: string | null, session: string | null) {
    if (prev === null || session === null || prev === session) return;
    if (this.running.has(prev)) {
      this.running.delete(prev);
      this.running.add(session);
      const progress = this.progress.get(prev) ?? { messages: new Map(), tools: new Map() };
      this.progress.delete(prev);
      this.progress.set(session, progress);
    }
    if (this.queued.has(prev)) {
      const items = this.queued.get(prev)!;
      this.queued.delete(prev);
      this.queued.set(session, items);
    }
    if (!this.commandTurns.has(chat) && this.running.has(session)) this.turnSessions.set(chat, [session, this.#monotonic() + TURN_SESSION_TTL]);
  }

  async streamingSession(chat: string) {
    const cached = this.turnSessions.get(chat);
    const now = this.#monotonic();
    if (cached !== undefined && cached[1] > now && this.running.has(cached[0])) return cached[0];
    const session = await this.sessionOf(chat);
    if (cached !== undefined) this.rotateTurn(chat, cached[0], session);
    if (session !== null && this.running.has(session) && !this.commandTurns.has(chat)) this.turnSessions.set(chat, [session, now + TURN_SESSION_TTL]);
    return session;
  }

  private async moveViewers(from: string, to: string) {
    for (const viewer of [...(this.subscribers.get(from) ?? [])]) this.watch(viewer, to);
    await this.broadcast({ kind: "session.moved", from, to });
  }

  async turnStarted(chat: string) {
    const session = await this.sessionOf(chat);
    if (session === null) return;
    this.#touchTurn(session);
    // A handoff continues the same turn in a new thread: the chat on screen follows it.
    const prev = this.startedIn.get(chat);
    this.startedIn.set(chat, session);
    if (prev !== undefined && prev !== session && this.running.has(prev)) {
      this.running.delete(prev);
      this.progress.delete(prev);
      this.queued.delete(prev);
      this.status.delete(prev);
      await this.moveViewers(prev, session);
    }
    if (this.commandTurns.has(chat)) {
      this.commandTurns.delete(chat);
      this.turnSessions.delete(chat);
    } else {
      this.turnSessions.set(chat, [session, this.#monotonic() + TURN_SESSION_TTL]);
    }
    this.running.add(session);
    this.progress.set(session, { messages: new Map(), tools: new Map() });
    await this.setStatus(session, WORKING);
    await this.event(session, "message.start");
  }

  async turnFinished(chat: string, outcome: unknown) {
    const startedIn = this.startedIn.get(chat);
    this.startedIn.delete(chat);
    const started = this.turnSessions.get(chat);
    this.turnSessions.delete(chat);
    // Always resolve fresh: context compaction or /new can rotate chat -> child session mid-turn.
    const session = await this.sessionOf(chat);
    for (const prev of new Set([started?.[0], startedIn])) {
      if (prev && prev !== session) {
        this.running.delete(prev);
        this.progress.delete(prev);
        this.queued.delete(prev);
        if (this.status.get(prev) === WORKING) {
          this.status.delete(prev);
          await this.broadcast({ kind: "status", session: prev, status: null, unread: false } as unknown as Frame);
        }
      }
    }
    if (session === null) return;
    // An archived chat is out of sight on purpose; it doesn't ping when a turn ends.
    const quiet = pyTruthy(await this.backend("is_archived", session));
    this.running.delete(session);
    this.progress.delete(session);
    this.queued.delete(session);
    const failed = outcome === "failure";
    if (![...this.requests.values()].some((r) => r.session === session)) await this.setStatus(session, failed ? FAILED : DONE, quiet);
    await this.event(session, "message.complete", { status: failed ? "error" : "complete" });
    const title = or(this.titles.get(session), "Nako") as string;
    const reply = this.lastText.has(session) ? this.lastText.get(session) : "";
    this.lastText.delete(session);
    if (failed && !quiet) {
      this.notify(session, title, "hit an error");
    } else if (outcome === "success") {
      if (!quiet) this.notify(session, title, preview(reply) || "done");
      if (this.signOffOn) this.spawn(() => this.signOff(session, reply));
    }
  }

  /**
   * Nako's one-liner about the turn that just ended: her own line from the saved reply when she
   * wrote one, otherwise a small model writes it. Best effort: without one the chat says "done".
   */
  async signOff(session: string, sent: unknown) {
    let line: unknown;
    try {
      const reply = or(await this.lastReply(session), sent);
      const [clean, own] = splitSignOff(reply);
      line = own;
      if (!truthy(line) && pyStrip(clean)) line = await this.backend("sign_off", clean);
    } catch {
      return;
    }
    if (truthy(line) && !this.running.has(session)) await this.event(session, "signoff", { text: line });
  }

  /** The turn's reply as saved, not as last streamed: the final send can land after the turn ends. */
  async lastReply(session: string) {
    try {
      return await this.backend("last_reply", session);
    } catch (error) {
      // A gateway without the lookup can still sign off using the final streamed text.
      if (error instanceof PyValueError && error.message === "no such call: last_reply") return "";
      throw error;
    }
  }

  /** A tool call starting ("running") or ending ("done"/"failed") in a running turn, for the live view. */
  async tool(session: string, callId: unknown, name: unknown, context: unknown, state: unknown) {
    if (!this.running.has(session)) return;
    const tool = { id: callId, name, context, state } as LiveTool;
    const progress = this.progress.get(session);
    if (progress) progress.tools.set(truthy(callId) ? (callId as string) : `#${progress.tools.size}`, tool);
    await this.event(session, "tool", tool);
  }

  /** A queued message was picked up by the running turn and persisted as steered. */
  async messageSteered(chat: string, messageId: unknown, rowId: unknown = null) {
    const session = (await this.streamingSession(chat)) || (await this.sessionOf(chat));
    if (session === null) return;
    const mid = truthy(messageId) ? pyStr(messageId) : "";
    if (this.queued.has(session) && mid) {
      const remaining = this.queued.get(session)!.filter((entry) => entry.id !== mid);
      if (remaining.length) this.queued.set(session, remaining);
      else this.queued.delete(session);
    }
    const payload: Record<string, unknown> = { id: mid };
    if (rowId !== null) payload.row_id = rowId;
    await this.event(session, "message.steered", payload);
  }

  /** Restore running turns, live tools, queued messages and open requests after a reconnect or a portal restart. */
  async syncTurns(turns: unknown) {
    for (const turn of truthy(turns) ? listOf(plain(turns)) : []) {
      const session = pyStr(or(get(turn, "session"), ""));
      if (!session) continue;
      const chat = get(turn, "chat");
      if (truthy(chat)) {
        const chatId = pyStr(chat);
        this.turnSessions.set(chatId, [session, this.#monotonic() + TURN_SESSION_TTL]);
        this.startedIn.set(chatId, session);
      }
      this.running.add(session);
      let progress = this.progress.get(session);
      if (!progress) this.progress.set(session, (progress = { messages: new Map(), tools: new Map() }));
      const tools = progress.tools;
      for (const entry of truthy(get(turn, "tools")) ? listOf(get(turn, "tools")) : []) {
        const callId = pyStr(or(get(entry, "callId"), or(get(entry, "id"), "")));
        tools.set(callId || `#${tools.size}`, {
          id: callId,
          name: pyStr(or(get(entry, "name"), "tool")),
          context: pyStr(or(get(entry, "context"), "")),
          state: pyStr(or(get(entry, "state"), "running")),
        });
      }
      const queued = (truthy(get(turn, "queued")) ? listOf(get(turn, "queued")) : [])
        .filter((q) => truthy(get(q, "id")))
        .map((q) => ({ id: pyStr(or(get(q, "id"), "")), text: pyStr(or(get(q, "text"), "")), timestamp: asFloat(pyFloatOf(or(get(q, "timestamp"), this.#now()))) }) as QueuedMessage);
      if (queued.length) this.queued.set(session, queued);
      else this.queued.delete(session);
      let restoredRequest = false;
      for (const req of truthy(get(turn, "requests")) ? listOf(get(turn, "requests")) : []) {
        const id = pyStr(or(get(req, "id"), ""));
        if (!id || this.requests.has(id)) continue;
        const entry = { ...plainObject(req), session } as HubRequest;
        this.requests.set(id, entry);
        restoredRequest = true;
        await this.publish(session, { kind: "request", request: requestView(entry) });
      }
      if (restoredRequest) await this.setStatus(session, NEEDS_YOU);
      else if (![...this.requests.values()].some((r) => r.session === session)) await this.setStatus(session, WORKING);
      await this.event(session, "turn.synced", { running: true, live: progressView(progress), queued: [...(this.queued.get(session) ?? [])] });
    }
  }

  /** Reconcile against an authoritative active-turns snapshot: drop turns that ended while disconnected and restore live ones. */
  async reconcileTurns(turns: unknown, beforeEpoch = this.#turnEpoch) {
    const items = truthy(turns) ? listOf(plain(turns)) : [];
    const active = new Set<string>();
    const activeRequests = new Set<string>();
    for (const turn of items) {
      const session = pyStr(or(get(turn, "session"), ""));
      if (!session) continue;
      active.add(session);
      for (const req of truthy(get(turn, "requests")) ? listOf(get(turn, "requests")) : []) {
        const id = pyStr(or(get(req, "id"), ""));
        if (id) activeRequests.add(id);
      }
    }
    const stale = new Set<string>();
    for (const session of this.running) if (!active.has(session)) stale.add(session);
    for (const [session, status] of this.status) {
      if ((status === WORKING || status === NEEDS_YOU) && !active.has(session)) stale.add(session);
    }
    for (const [id, req] of [...this.requests]) {
      if (activeRequests.has(id)) continue;
      if ((this.#turnTouched.get(req.session) ?? 0) > beforeEpoch) continue;
      this.requests.delete(id);
      await this.publish(req.session, { kind: "request.closed", id });
      if (this.status.get(req.session) === NEEDS_YOU && active.has(req.session) && ![...this.requests.values()].some((r) => r.session === req.session)) {
        await this.setStatus(req.session, WORKING);
      }
    }
    for (const session of stale) {
      if ((this.#turnTouched.get(session) ?? 0) > beforeEpoch) continue;
      this.running.delete(session);
      this.progress.delete(session);
      this.queued.delete(session);
      this.lastText.delete(session);
      for (const [chat, [sid]] of [...this.turnSessions]) if (sid === session) this.turnSessions.delete(chat);
      for (const [chat, sid] of [...this.startedIn]) if (sid === session) this.startedIn.delete(chat);
      if (this.status.get(session) === WORKING || this.status.get(session) === NEEDS_YOU) {
        this.status.delete(session);
        await this.broadcast({ kind: "status", session, status: null, unread: false } as unknown as Frame);
      }
      await this.event(session, "message.complete", { status: "complete" });
    }
    await this.syncTurns(items);
  }

  /**
   * A message the gateway sent or edited. Inside a turn it shows live until the reply is saved;
   * outside one (a cron post, a message from another platform) it's a notification.
   */
  async outgoing(chat: string, messageId: string, text: unknown) {
    const session = await this.streamingSession(chat);
    if (session === null) return;
    this.lastText.set(session, text);
    const shown = splitSignOff(text)[0];
    // Read before anything is shown, so the alert goes out as soon as the message does.
    const quiet = !this.running.has(session) && pyTruthy(await this.backend("is_archived", session));
    const progress = this.progress.get(session);
    if (this.running.has(session) && progress) {
      // `after`: how many tool calls had started when its text last changed, as the app counts.
      const was = progress.messages.get(messageId);
      const after = was && was.text === shown ? was.after : progress.tools.size;
      progress.messages.set(messageId, { id: messageId, text: shown, after });
    }
    await this.event(session, "gateway.message", { id: messageId, text: shown });
    if (this.running.has(session)) return;
    if (!quiet) this.notify(session, or(this.titles.get(session), "Nako") as string, preview(text) || "new message");
    await new Promise((resolve) => setTimeout(resolve, this.#mirrorSettle * 1000));
    await this.event(session, "message.complete", { status: "complete" });
    await this.broadcast({ kind: "sessions.changed" });
  }

  /** An approval or a question the gateway wants answered: {id, method, params, private}. */
  async ask(chat: string, request: unknown) {
    // Always resolve fresh so approvals after mid-turn compaction land on the active child session.
    const cached = this.turnSessions.get(chat);
    const session = await this.sessionOf(chat);
    if (cached !== undefined) this.rotateTurn(chat, cached[0], session);
    if (session === null) return;
    this.#touchTurn(session);
    const entry = { ...plainObject(request), session } as HubRequest;
    this.requests.set(item(entry, "id") as string, entry);
    await this.setStatus(session, NEEDS_YOU);
    await this.publish(session, { kind: "request", request: requestView(entry) });
    const method = item(entry, "method");
    let what = method === "approval" ? "needs your ok" : method === "clarify" ? "has a question" : "needs you";
    if (method === "secret") what = `needs ${pyStr(or(get(item(entry, "params"), "name"), "a secret"))}`;
    this.notify(session, or(this.titles.get(session), "Nako") as string, what);
  }

  async settle(requestId: string) {
    const request = this.requests.get(requestId);
    if (request === undefined) return;
    this.requests.delete(requestId);
    const session = request.session;
    await this.publish(session, { kind: "request.closed", id: requestId });
    if (![...this.requests.values()].some((r) => r.session === session) && this.status.get(session) === NEEDS_YOU) await this.setStatus(session, WORKING);
  }

  async answer(requestId: unknown, result: unknown) {
    const id = pyStr(requestId);
    const request = this.requests.get(id);
    if (request === undefined) throw new PyValueError("That request is no longer open");
    let answer: Record<string, unknown>;
    if (request.method === "secret") {
      const value = get(result, "value");
      if (truthy(get(result, "declined"))) answer = { declined: true };
      else if (typeof value === "string" && value) answer = { value };
      else throw new PyValueError("Type the secret first");
    } else if (request.method === "approval") {
      const choice = get(result, "choice");
      const choices = get(request.params, "choices") ?? [];
      if (!pyIn(choice, choices)) throw new PyValueError("Pick one of the offered options");
      answer = { choice };
    } else {
      const answers = get(result, "answers");
      if (!isMapping(answers)) throw new PyValueError("Answer the questions first");
      const entries = answers instanceof Map ? [...answers] : Object.entries(answers);
      answer = { answers: Object.fromEntries(entries.map(([k, v]) => [pyStr(k), v === null ? null : pyStr(v)])) };
    }
    await this.backend("resolve", request, answer);
    await this.settle(id);
    return { ok: true as const };
  }

  // Secrets, kept by the agent-secrets plugin in the gateway; the app lists and reveals them.

  async secrets() {
    return this.backend("secrets");
  }

  async secret(name: unknown) {
    return this.backend("secret", pyStr(name));
  }

  async setSecret(name: unknown, value: unknown, note: unknown = null) {
    await this.backend("set_secret", pyStr(name), value, note);
    await this.secretsChanged();
  }

  async removeSecret(name: unknown) {
    const removed = await this.backend("remove_secret", pyStr(name));
    await this.secretsChanged();
    return removed;
  }

  async secretsChanged() {
    await this.broadcast({ kind: "secrets.changed" });
  }

  // Providers: signed-in accounts and API keys, read and changed from Settings.

  async providers() {
    return this.backend("providers");
  }

  async setProviderKey(slug: unknown, value: unknown) {
    await this.backend("set_provider_key", pyStr(slug), value);
    await this.providersChanged();
  }

  async removeProviderKey(slug: unknown) {
    await this.backend("remove_provider_key", pyStr(slug));
    await this.providersChanged();
  }

  async startProviderSignin(slug: unknown) {
    const started = await this.backend("start_provider_signin", pyStr(slug));
    await this.providersChanged();
    return started;
  }

  async providerSignin(slug: unknown, session: unknown) {
    const status = await this.backend("provider_signin", pyStr(slug), pyStr(session));
    if (get(status, "status") === "approved") await this.providersChanged();
    return status;
  }

  async startAccountSignin(slug: unknown, target: unknown = null) {
    return this.backend("start_account_signin", pyStr(slug), target);
  }

  async finishAccountSignin(slug: unknown, attempt: unknown, code: unknown) {
    const result = await this.backend("finish_account_signin", pyStr(slug), pyStr(attempt), code);
    await this.providersChanged();
    return result;
  }

  async accountSignin(slug: unknown, attempt: unknown) {
    const status = await this.backend("account_signin", pyStr(slug), pyStr(attempt));
    if (get(status, "status") === "done") await this.providersChanged();
    return status;
  }

  async cancelAccountSignin(slug: unknown, attempt: unknown) {
    await this.backend("cancel_account_signin", pyStr(slug), pyStr(attempt));
  }

  async removeAccount(slug: unknown, account: unknown) {
    await this.backend("remove_account", pyStr(slug), pyStr(account));
    await this.providersChanged();
  }

  async providersChanged() {
    this.invalidateModels();
    await this.broadcast({ kind: "providers.changed" });
  }

  // MCP servers: what the agent keeps, read and changed from Settings.

  async mcpServers() {
    return this.backend("mcp_servers");
  }

  async mcpCatalog() {
    return this.backend("mcp_catalog");
  }

  async mcpTest(name: unknown) {
    return this.backend("mcp_test", pyStr(name));
  }

  /** Any write: run it, then tell every open tab to reread the list. */
  async mcpChange(method: McpWrite, ...args: unknown[]) {
    const result = await this.backend(method, ...args);
    await this.mcpChanged();
    return result;
  }

  async mcpSignin(flow: unknown) {
    const status = await this.backend("mcp_signin", pyStr(flow));
    if (get(status, "status") === "approved") await this.mcpChanged();
    return status;
  }

  async mcpOauthCallback(name: unknown, code: unknown, state: unknown, error: unknown, iss: unknown) {
    return this.backend("mcp_oauth_callback", pyStr(name), code, state, error, iss);
  }

  async mcpChanged() {
    await this.broadcast({ kind: "mcp.changed" });
  }
}

/** `for row in rows` over a backend list. */
function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new PyCrash("not a list");
  return value;
}

/** `{**value}` for a backend dict (a Map off the link, a plain object in tests). */
function plainObject(value: unknown): Record<string, unknown> {
  const out = plain(value);
  if (!isMapping(out)) throw new PyCrash("not a dict");
  return out as Record<string, unknown>;
}

/** A Python float as json.dumps writes it: a whole number keeps its ".0". */
const asFloat = (value: number) => (Number.isInteger(value) ? new PyFloat(value) : value);


/** `value in container` for a list, a dict's keys or a str's substrings. */
function pyIn(value: unknown, container: unknown) {
  if (Array.isArray(container)) return container.some((entry) => pyEq(entry, value));
  if (typeof container === "string") {
    if (typeof value !== "string") throw new PyCrash("'in <string>' requires string as left operand");
    return container.includes(value);
  }
  if (isMapping(container)) {
    if (Array.isArray(value) || isMapping(value)) throw new PyCrash("unhashable type");
    return container instanceof Map ? container.has(value as string) : Object.hasOwn(container, value as string);
  }
  throw new PyCrash("argument is not iterable");
}
