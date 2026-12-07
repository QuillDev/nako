/**
 * Browser socket hub, live turn/request state, and backend call orchestration.
 */
import { BadRequestError, isRecord } from "../errors.ts";
import { FROM_THREAD_PREVIEW, SESSION_ID, fromThreadLine, preview, processLabel, progressView, requestView, splitSignOff } from "../transcript/transcript.ts";
import type { AgentCall, Alert, ChatStatus, Frame, HubClient, HubRequest, Json, LiveMessage, LiveTool, McpWrite, QueuedMessage, StatusFrame, StickerFrame, Upload } from "./api.ts";

export const WORKING = "working";
export const NEEDS_YOU = "needs you";
export const DONE = "done";
export const FAILED = "failed";
export const SEND_TIMEOUT = 5;
export const SEND_CONCURRENCY = 32;
export const INBOX = "inbox";
export const CHANNELS = new Set([INBOX]);
export const MAX_FILE = 25 * 1024 * 1024;
export const TURN_SESSION_TTL = 2.0;
export const MIRROR_SETTLE = 1.0;

const field = (row: unknown, key: string): unknown => (isRecord(row) ? row[key] : undefined);
const strOr = (value: unknown, fallback = "") => (value === null || value === undefined ? fallback : String(value));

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
  now?: () => number;
  monotonic?: () => number;
  uuid?: () => string;
  mirrorSettle?: number;
  alert?: Alert;
  sendTimeout?: number;
  warn?: (message: string, error: unknown) => void;
};

export class Hub {
  backend: AgentCall;
  alert: Alert;
  readonly clients = new Set<HubClient>();
  readonly subscribers = new Map<string, Set<HubClient>>();
  readonly viewing = new Map<HubClient, string>();
  readonly looking = new Set<HubClient>();
  readonly status = new Map<string, ChatStatus>();
  readonly unread = new Set<string>();
  readonly requests = new Map<string, HubRequest>();
  readonly running = new Set<string>();
  readonly titles = new Map<string, unknown>();
  inboxes: Set<string> | null = null;
  readonly progress = new Map<string, { messages: Map<string, LiveMessage>; tools: Map<string, LiveTool> }>();
  readonly queued = new Map<string, QueuedMessage[]>();
  connected = true;
  hermesBuild: Json = null;
  signOffOn = true;
  readonly turnSessions = new Map<string, [string, number]>();
  readonly commandTurns = new Set<string>();
  readonly startedIn = new Map<string, string>();
  shownSticker: StickerFrame | null = null;
  readonly tasks = new Set<Promise<void>>();
  readonly #slots = new Slots(SEND_CONCURRENCY);
  readonly #sendTimeout: number;
  readonly #warn: (message: string, error: unknown) => void;
  readonly #now: () => number;
  readonly #monotonic: () => number;
  readonly #uuid: () => string;
  readonly #mirrorSettle: number;
  readonly lastText = new Map<string, unknown>();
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

  spawn(work: () => Promise<void>) {
    const task = new Promise<void>((resolve) => setImmediate(resolve)).then(work).catch((error) => this.#warn("portal: background task failed:", error));
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
  }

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
    const raw = JSON.stringify(message);
    await Promise.all(targets.map((client) => this.#slots.run(async () => {
      try {
        await within(client.sendText(raw), this.#sendTimeout);
      } catch {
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

  statusFrames() {
    return [...this.status.keys()].map((session) => this.statusFrame(session));
  }

  read(session: string | null | undefined) {
    if (session === null || session === undefined || !this.unread.has(session) || !this.seen(session)) return;
    this.unread.delete(session);
    if (this.status.has(session)) this.spawn(() => this.broadcast(this.statusFrame(session)));
  }

  async setStatus(session: string, status: ChatStatus, archived: boolean | null = null) {
    let unread = false;
    if ((status === DONE || status === FAILED) && !this.seen(session)) {
      unread = !(archived === null ? Boolean(await this.backend("is_archived", session)) : archived);
    }
    if (this.status.get(session) === status && this.unread.has(session) === unread) return;
    this.status.set(session, status);
    if (unread) this.unread.add(session);
    else this.unread.delete(session);
    await this.broadcast(this.statusFrame(session));
  }

  // Sessions

  async searchSessions(query: unknown) {
    if (typeof query !== "string" || Array.from(query.trim()).length < 2) return [];
    return this.backend("search_sessions", query);
  }

  async sessions() {
    const rows: Record<string, unknown>[] = [];
    const inboxes = new Set<string>();
    const raw = await this.backend("sessions");
    for (const row of Array.isArray(raw) ? raw : []) {
      const session = String(field(row, "id") ?? "");
      this.titles.set(session, field(row, "title") || "");
      const chat = field(row, "chat_id") ?? null;
      if (typeof chat === "string" && CHANNELS.has(chat)) inboxes.add(session);
      const previewText = typeof field(row, "preview") === "string" ? (field(row, "preview") as string) : "";
      rows.push({
        id: session,
        chat,
        title: field(row, "title") || previewText || "untitled",
        preview: previewText.replace(FROM_THREAD_PREVIEW, ""),
        started_at: field(row, "started_at") || 0,
        message_count: field(row, "message_count") || 0,
        source: "portal",
        notifications: chat === INBOX,
        pinned: Boolean(field(row, "pinned")),
        status: this.status.get(session) ?? null,
        finished: this.unread.has(session),
      });
    }
    this.inboxes = inboxes;
    return rows;
  }

  async portalOnly(session: string) {
    if ((await this.backend("chat_of", session)) === null) {
      throw new BadRequestError("This chat isn't a portal thread, so it can only be read here");
    }
  }

  async archived() {
    const raw = await this.backend("archived_sessions");
    return (Array.isArray(raw) ? raw : []).map((row) => ({
      id: field(row, "id"),
      title: field(row, "title") || field(row, "preview") || "untitled",
      started_at: field(row, "started_at") || 0,
    }));
  }

  async openPage(session: string, before: number | null = null, since: number | null = null) {
    const thread = await this.backend("thread_page", session, before, since);
    if (!isRecord(thread)) throw new BadRequestError("No such chat");
    const movedTo = thread.moved_to;
    const opened = await this.openedState(
      movedTo ? String(movedTo) : session,
      thread.title || "",
      thread.source,
      Array.isArray(thread.messages) ? thread.messages : [],
      thread.last_active ?? null,
    );
    const next = thread.next;
    const refreshFrom = thread.refreshFrom;
    return {
      ...opened,
      start: 0,
      cursor: Number(thread.cursor ?? 0),
      ...(next ? { next: Number(next) } : {}),
      ...(refreshFrom ? { refreshFrom: Number(refreshFrom) } : {}),
      ...(movedTo ? { moved_to: String(movedTo) } : {}),
    };
  }

  async threadStatus(session: string, last: number, tools: number) {
    const thread = await this.backend("thread_status", session, last, tools);
    if (!isRecord(thread)) throw new BadRequestError("No such chat");
    return this.openedState(
      session,
      thread.title ?? "",
      thread.source,
      Array.isArray(thread.messages) ? thread.messages : [],
      thread.last_active ?? null,
    );
  }

  private async openedState(session: string, title: unknown, source: unknown, shown: unknown[], lastActive: unknown) {
    const renamed = this.titles.has(session) && this.titles.get(session) !== title;
    this.titles.set(session, title);
    if (renamed) await this.broadcast({ kind: "sessions.changed" });
    const progress = this.progress.get(session);
    return {
      session,
      source: source || "portal",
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
    const chat = archived ? await this.backend("chat_of", session) : null;
    if (chat === INBOX) throw new BadRequestError("The Notifications chat can't be archived");
    await this.backend("set_archived", session, archived);
    if (archived && this.unread.has(session)) {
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
    await this.publish(session, { kind: "event", type, payload: payload ?? {} });
  }

  async create(text: unknown, files: Upload[] = [], title: unknown = null, cwd: unknown = null, yolo: unknown = false, archived: unknown = false, sender: unknown = null, model: unknown = null) {
    const chat = this.#uuid().slice(0, 16);
    const session = (cwd ? await this.backend("new_thread", chat, title, cwd) : await this.backend("new_thread", chat, title)) as string;
    if (model) {
      const selected = await this.setSessionModel(session, model);
      if (selected.confirmation) return { session, ...selected };
    }
    if (archived) await this.backend("set_archived", session, true);
    if (yolo) await this.backend("set_yolo", chat);
    const submitted = await this.send(session, text, files, sender);
    await this.broadcast({ kind: "sessions.changed" });
    return { session, ...submitted };
  }

  async adopt(session: string) {
    const chat = this.#uuid().slice(0, 16);
    const adopted = await this.backend("adopt", chat, session);
    await this.broadcast({ kind: "sessions.changed" });
    return { session: adopted };
  }

  async chatOf(session: string) {
    const chat = await this.backend("chat_of", session);
    if (chat === null || chat === undefined) {
      throw new BadRequestError("This chat isn't a portal thread, so it can't take new messages here");
    }
    return chat;
  }

  async send(session: string, text: unknown, files: Upload[] = [], sender: unknown = null, clientId: unknown = null): Promise<Record<string, unknown>> {
    files = [...files];
    let body = strOr(text).trim();
    if (!body && !files.length) throw new BadRequestError("Nothing to send");
    for (const upload of files) if (upload.data.length > MAX_FILE) throw new BadRequestError("Files must be under 25 MiB");
    const chat = await this.chatOf(session);
    const command = body.startsWith("/") && !body.startsWith("/skill:");
    if (command) {
      this.commandTurns.add(chat as string);
      this.turnSessions.delete(chat as string);
    }
    let ack: unknown;
    if (sender !== null && !command) {
      const senderId = strOr(sender);
      if (!SESSION_ID.test(senderId)) throw new BadRequestError("The sending thread's id isn't a session id");
      const title = await this.backend("title_of", senderId);
      body = fromThreadLine(senderId, title) + body;
      ack = await this.backend("inbound", chat, body, files, clientId, { type: "thread", id: senderId });
    } else if (clientId !== null) {
      ack = await this.backend("inbound", chat, body, files, clientId);
    } else {
      ack = await this.backend("inbound", chat, body, files);
    }
    const delivery = isRecord(ack) ? ack.delivery : null;
    const acceptedIn = isRecord(ack) ? ack.session : null;
    if (typeof acceptedIn === "string" && acceptedIn !== session) {
      await this.moveViewers(session, acceptedIn);
      session = acceptedIn;
    }
    if (delivery === "queued") {
      const ackRec = ack as Record<string, unknown>;
      const entry: QueuedMessage = {
        id: strOr(ackRec.id || clientId || this.#uuid()),
        text: strOr(ackRec.text || body),
        timestamp: Number(ackRec.timestamp ?? this.#now()),
      };
      this.#touchTurn(session);
      this.running.add(session);
      if (!this.progress.has(session)) this.progress.set(session, { messages: new Map(), tools: new Map() });
      let pending = this.queued.get(session);
      if (!pending) this.queued.set(session, (pending = []));
      if (!pending.some((existing) => existing.id === entry.id)) pending.push(entry);
      await this.setStatus(session, WORKING);
      await this.event(session, "message.queued", entry);
      return { status: "queued", id: entry.id, timestamp: entry.timestamp };
    }
    if (delivery === "started") {
      const ackRec = ack as Record<string, unknown>;
      this.#touchTurn(session);
      this.running.add(session);
      if (!this.progress.has(session)) this.progress.set(session, { messages: new Map(), tools: new Map() });
      await this.setStatus(session, WORKING);
      const result: Record<string, unknown> = { status: "started", id: strOr(ackRec.id || clientId || "") };
      if (ackRec.row_id !== null && ackRec.row_id !== undefined) result.row_id = ackRec.row_id;
      if (ackRec.timestamp !== null && ackRec.timestamp !== undefined) result.timestamp = ackRec.timestamp;
      return result;
    }
    if (delivery === "stopped") return { status: "stopped" };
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

  async processes(session: string) {
    const raw = await this.backend("processes", session);
    const rows = (Array.isArray(raw) ? raw : [])
      .filter(isRecord)
      .map((p) => [p, !p.running, -Number(p.started_at ?? 0)] as const);
    rows.sort((a, b) => (a[1] !== b[1] ? Number(a[1]) - Number(b[1]) : a[2] - b[2]));
    return rows.map(([p]) => ({ ...p, label: processLabel(p.command) }));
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
    if (!(await this.backend("chat_of", session))) throw new BadRequestError("No chat with that id");
    const current = await this.backend("session_model", session);
    if (!isRecord(current)) throw new BadRequestError("model-controls is not enabled");
    return current;
  }

  async setSessionModel(session: string, body: unknown): Promise<Record<string, unknown>> {
    if (this.running.has(session)) throw new BadRequestError("Wait for this turn to finish");
    const result = await this.backend("set_session_model", session, body);
    if (isRecord(result) && result.confirmation) return result;
    await this.broadcast({ kind: "model.changed", session });
    return this.sessionModel(session);
  }

  async command(session: string, text: unknown) {
    const result = await this.send(session, text);
    return { output: null, sent: result.status !== "stopped" };
  }

  // Gateway events (called over the link)

  async sessionOf(chat: string) {
    return (await this.backend("session_of", chat)) as string | null;
  }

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
    const quiet = Boolean(await this.backend("is_archived", session));
    this.running.delete(session);
    this.progress.delete(session);
    this.queued.delete(session);
    const failed = outcome === "failure";
    if (![...this.requests.values()].some((r) => r.session === session)) await this.setStatus(session, failed ? FAILED : DONE, quiet);
    await this.event(session, "message.complete", { status: failed ? "error" : "complete" });
    const title = String(this.titles.get(session) || "Nako");
    const reply = this.lastText.get(session) ?? "";
    this.lastText.delete(session);
    if (failed && !quiet) {
      this.notify(session, title, "hit an error");
    } else if (outcome === "success") {
      if (!quiet) this.notify(session, title, preview(reply) || "done");
      if (this.signOffOn) this.spawn(() => this.signOff(session, reply));
    }
  }

  async signOff(session: string, sent: unknown) {
    let line: unknown;
    try {
      const reply = (await this.lastReply(session)) || sent;
      const [clean, own] = splitSignOff(reply);
      line = own;
      if (!line && clean.trim()) line = await this.backend("sign_off", clean);
    } catch {
      return;
    }
    if (line && !this.running.has(session)) await this.event(session, "signoff", { text: line });
  }

  async lastReply(session: string) {
    try {
      return await this.backend("last_reply", session);
    } catch (error) {
      if (error instanceof BadRequestError && error.message === "no such call: last_reply") return "";
      throw error;
    }
  }

  async tool(session: string, callId: unknown, name: unknown, context: unknown, state: unknown) {
    if (!this.running.has(session)) return;
    const tool = { id: callId, name, context, state } as LiveTool;
    const progress = this.progress.get(session);
    if (progress) progress.tools.set(callId ? String(callId) : `#${progress.tools.size}`, tool);
    await this.event(session, "tool", tool);
  }

  async messageSteered(chat: string, messageId: unknown, rowId: unknown = null) {
    const session = (await this.streamingSession(chat)) || (await this.sessionOf(chat));
    if (session === null) return;
    const mid = messageId ? String(messageId) : "";
    if (this.queued.has(session) && mid) {
      const remaining = this.queued.get(session)!.filter((entry) => entry.id !== mid);
      if (remaining.length) this.queued.set(session, remaining);
      else this.queued.delete(session);
    }
    const payload: Record<string, unknown> = { id: mid };
    if (rowId !== null) payload.row_id = rowId;
    await this.event(session, "message.steered", payload);
  }

  async syncTurns(turns: unknown) {
    for (const turn of Array.isArray(turns) ? turns : []) {
      if (!isRecord(turn)) continue;
      const session = strOr(turn.session);
      if (!session) continue;
      if (turn.chat) {
        const chatId = strOr(turn.chat);
        this.turnSessions.set(chatId, [session, this.#monotonic() + TURN_SESSION_TTL]);
        this.startedIn.set(chatId, session);
      }
      this.running.add(session);
      let progress = this.progress.get(session);
      if (!progress) this.progress.set(session, (progress = { messages: new Map(), tools: new Map() }));
      const tools = progress.tools;
      for (const entry of Array.isArray(turn.tools) ? turn.tools : []) {
        if (!isRecord(entry)) continue;
        const callId = strOr(entry.callId || entry.id);
        tools.set(callId || `#${tools.size}`, {
          id: callId,
          name: strOr(entry.name, "tool"),
          context: strOr(entry.context),
          state: strOr(entry.state, "running"),
        });
      }
      const queued = (Array.isArray(turn.queued) ? turn.queued : [])
        .filter((q): q is Record<string, unknown> => isRecord(q) && Boolean(q.id))
        .map((q) => ({ id: strOr(q.id), text: strOr(q.text), timestamp: Number(q.timestamp ?? this.#now()) }));
      if (queued.length) this.queued.set(session, queued);
      else this.queued.delete(session);
      let restoredRequest = false;
      for (const req of Array.isArray(turn.requests) ? turn.requests : []) {
        if (!isRecord(req)) continue;
        const id = strOr(req.id);
        if (!id || this.requests.has(id)) continue;
        const entry = { ...req, session } as HubRequest;
        this.requests.set(id, entry);
        restoredRequest = true;
        await this.publish(session, { kind: "request", request: requestView(entry) });
      }
      if (restoredRequest) await this.setStatus(session, NEEDS_YOU);
      else if (![...this.requests.values()].some((r) => r.session === session)) await this.setStatus(session, WORKING);
      await this.event(session, "turn.synced", { running: true, live: progressView(progress), queued: [...(this.queued.get(session) ?? [])] });
    }
  }

  async reconcileTurns(turns: unknown, beforeEpoch = this.#turnEpoch) {
    const items = Array.isArray(turns) ? turns.filter(isRecord) : [];
    const active = new Set<string>();
    const activeRequests = new Set<string>();
    for (const turn of items) {
      const session = strOr(turn.session);
      if (!session) continue;
      active.add(session);
      for (const req of Array.isArray(turn.requests) ? turn.requests : []) {
        if (isRecord(req) && req.id) activeRequests.add(strOr(req.id));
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

  async outgoing(chat: string, messageId: string, text: unknown) {
    const session = await this.streamingSession(chat);
    if (session === null) return;
    this.lastText.set(session, text);
    const shown = splitSignOff(text)[0];
    const quiet = !this.running.has(session) && Boolean(await this.backend("is_archived", session));
    const progress = this.progress.get(session);
    if (this.running.has(session) && progress) {
      const was = progress.messages.get(messageId);
      const after = was && was.text === shown ? was.after : progress.tools.size;
      progress.messages.set(messageId, { id: messageId, text: shown, after });
    }
    await this.event(session, "gateway.message", { id: messageId, text: shown });
    if (this.running.has(session)) return;
    if (!quiet) this.notify(session, String(this.titles.get(session) || "Nako"), preview(text) || "new message");
    await new Promise((resolve) => setTimeout(resolve, this.#mirrorSettle * 1000));
    await this.event(session, "message.complete", { status: "complete" });
    await this.broadcast({ kind: "sessions.changed" });
  }

  async ask(chat: string, request: unknown) {
    const cached = this.turnSessions.get(chat);
    const session = await this.sessionOf(chat);
    if (cached !== undefined) this.rotateTurn(chat, cached[0], session);
    if (session === null || !isRecord(request)) return;
    this.#touchTurn(session);
    const entry = { ...request, session } as HubRequest;
    this.requests.set(String(entry.id), entry);
    await this.setStatus(session, NEEDS_YOU);
    await this.publish(session, { kind: "request", request: requestView(entry) });
    const method = entry.method;
    let what = method === "approval" ? "needs your ok" : method === "clarify" ? "has a question" : "needs you";
    if (method === "secret") what = `needs ${strOr(field(entry.params, "name"), "a secret")}`;
    this.notify(session, String(this.titles.get(session) || "Nako"), what);
  }

  async settle(requestId: string) {
    const request = this.requests.get(requestId);
    if (request === undefined) return;
    this.requests.delete(requestId);
    const session = request.session;
    await this.publish(session, { kind: "request.closed", id: requestId });
    if (![...this.requests.values()].some((r) => r.session === session) && this.status.get(session) === NEEDS_YOU) {
      await this.setStatus(session, WORKING);
    }
  }

  async answer(requestId: unknown, result: unknown) {
    const id = strOr(requestId);
    const request = this.requests.get(id);
    if (request === undefined) throw new BadRequestError("That request is no longer open");
    const body = isRecord(result) ? result : {};
    let answer: Record<string, unknown>;
    if (request.method === "secret") {
      if (body.declined) answer = { declined: true };
      else if (typeof body.value === "string" && body.value) answer = { value: body.value };
      else throw new BadRequestError("Type the secret first");
    } else if (request.method === "approval") {
      const choice = body.choice;
      const choices = Array.isArray(request.params?.choices) ? request.params.choices : [];
      if (!choices.includes(choice)) throw new BadRequestError("Pick one of the offered options");
      answer = { choice };
    } else {
      const answers = body.answers;
      if (!isRecord(answers)) throw new BadRequestError("Answer the questions first");
      answer = { answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v === null ? null : String(v)])) };
    }
    await this.backend("resolve", request, answer);
    await this.settle(id);
    return { ok: true as const };
  }

  // Secrets

  async secrets() { return this.backend("secrets"); }
  async secret(name: unknown) { return this.backend("secret", strOr(name)); }
  async setSecret(name: unknown, value: unknown, note: unknown = null) {
    await this.backend("set_secret", strOr(name), value, note);
    await this.secretsChanged();
  }
  async removeSecret(name: unknown) {
    const removed = await this.backend("remove_secret", strOr(name));
    await this.secretsChanged();
    return removed;
  }
  async secretsChanged() { await this.broadcast({ kind: "secrets.changed" }); }

  // Providers

  async providers() { return this.backend("providers"); }
  async setProviderKey(slug: unknown, value: unknown) {
    await this.backend("set_provider_key", strOr(slug), value);
    await this.providersChanged();
  }
  async removeProviderKey(slug: unknown) {
    await this.backend("remove_provider_key", strOr(slug));
    await this.providersChanged();
  }
  async startProviderSignin(slug: unknown) {
    const started = await this.backend("start_provider_signin", strOr(slug));
    await this.providersChanged();
    return started;
  }
  async providerSignin(slug: unknown, session: unknown) {
    const status = await this.backend("provider_signin", strOr(slug), strOr(session));
    if (field(status, "status") === "approved") await this.providersChanged();
    return status;
  }
  async startAccountSignin(slug: unknown, target: unknown = null) {
    return this.backend("start_account_signin", strOr(slug), target);
  }
  async finishAccountSignin(slug: unknown, attempt: unknown, code: unknown) {
    const result = await this.backend("finish_account_signin", strOr(slug), strOr(attempt), code);
    await this.providersChanged();
    return result;
  }
  async accountSignin(slug: unknown, attempt: unknown) {
    const status = await this.backend("account_signin", strOr(slug), strOr(attempt));
    if (field(status, "status") === "done") await this.providersChanged();
    return status;
  }
  async cancelAccountSignin(slug: unknown, attempt: unknown) {
    await this.backend("cancel_account_signin", strOr(slug), strOr(attempt));
  }
  async removeAccount(slug: unknown, account: unknown) {
    await this.backend("remove_account", strOr(slug), strOr(account));
    await this.providersChanged();
  }
  async providersChanged() {
    this.invalidateModels();
    await this.broadcast({ kind: "providers.changed" });
  }

  // MCP servers

  async mcpServers() { return this.backend("mcp_servers"); }
  async mcpCatalog() { return this.backend("mcp_catalog"); }
  async mcpTest(name: unknown) { return this.backend("mcp_test", strOr(name)); }
  async mcpChange(method: McpWrite, ...args: unknown[]) {
    const result = await this.backend(method, ...args);
    await this.mcpChanged();
    return result;
  }
  async mcpSignin(flow: unknown) {
    const status = await this.backend("mcp_signin", strOr(flow));
    if (field(status, "status") === "approved") await this.mcpChanged();
    return status;
  }
  async mcpOauthCallback(name: unknown, code: unknown, state: unknown, error: unknown, iss: unknown) {
    return this.backend("mcp_oauth_callback", strOr(name), code, state, error, iss);
  }
  async mcpChanged() { await this.broadcast({ kind: "mcp.changed" }); }
}
