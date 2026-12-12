/** Runs the modules each profile has turned on, and carries out what they ask of the core. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { type AppConfig, loadProfileEnv } from "../config/index.ts";
import type { NakoRuntime, ThreadSignal } from "../runtime.ts";
import type { PortalApiCall } from "../tools/groups.ts";
import type { RegisteredTool } from "../tools/registry.ts";
import type { FieldKind, ModuleActions, ModuleChat, ModuleContext, ModuleStore, NakoModule, ThreadEvent } from "./api.ts";

const SYNC_MS = 5_000;
const FLUSH_MS = 60_000;
const GIVE_UP_MS = 60 * 60_000;
const SENT_KEPT_MS = 90 * 24 * 60 * 60_000;
const OUTBOX = "module-outbox:";
const SENT = "module-sent:";
const THREAD = "module-thread:";

const OutboxSchema = z.object({
  module: z.string(), profile: z.string(), session: z.string(), text: z.string(), marker: z.string(),
  since: z.number(), giveUpAfterMs: z.number(),
});
type OutboxEntry = z.infer<typeof OutboxSchema>;

export type ModuleField = { key: string; label: string; kind: FieldKind };
/** A module as Portal's settings show it. */
export type ModuleView = { name: string; title: string; enabled: boolean; error: string | null; fields: ModuleField[]; settings: Record<string, unknown> };

export type ModuleHostDeps = {
  runtime: NakoRuntime;
  modules: readonly NakoModule[];
  /** Portal's loopback API. */
  portal: PortalApiCall;
  notify: (profile: string, text: string) => Promise<void>;
  post: (profile: string, target: string, text: string) => Promise<void>;
  judge: (profile: string, ask: Parameters<ModuleActions["judge"]>[0]) => ReturnType<ModuleActions["judge"]>;
  now?: () => number;
};

type Running = {
  /** What it was started with; a change stops it and starts it again. */
  state: string;
  error: string | null;
  webhooks: Map<string, (request: Request) => Promise<Response>>;
  stops: Array<() => void>;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const logged = (error: unknown) => console.error("modules:", error);
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

function fieldsOf(module: NakoModule): ModuleField[] {
  return Object.entries(module.settings.shape).map(([key, schema]) => {
    const meta = (schema as z.ZodType).meta() as { label?: string; kind?: FieldKind } | undefined;
    return { key, label: meta?.label ?? key, kind: meta?.kind ?? "text" };
  });
}

export class ModuleHost {
  readonly #deps: ModuleHostDeps;
  readonly #running = new Map<string, Running>();
  readonly #starting = new Map<string, Promise<string>>();
  readonly #sending = new Map<string, Promise<void>>();
  #active = false;
  #timers: ReturnType<typeof setInterval>[] = [];
  #syncing: Promise<void> = Promise.resolve();

  constructor(deps: ModuleHostDeps) {
    this.#deps = deps;
  }

  /** Only the newest Nako of a handover chain starts its modules. */
  start() {
    if (this.#active) return;
    this.#active = true;
    const sync = () => void this.sync().catch(logged);
    const flush = () => void this.flush().catch(logged);
    this.#timers = [setInterval(sync, SYNC_MS), setInterval(flush, FLUSH_MS)];
    sync();
    flush();
  }

  stop() {
    this.#active = false;
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    for (const id of this.#running.keys()) this.#stopOne(id);
  }

  /** Starts, stops and restarts modules to match every profile's config. */
  sync(): Promise<void> {
    const run = this.#syncing.catch(() => undefined).then(() => this.#sync());
    this.#syncing = run;
    return run;
  }

  async #sync() {
    for (const profile of this.#deps.runtime.profiles()) {
      const config = await this.#deps.runtime.config.get(profile);
      for (const module of this.#deps.modules) {
        if (!this.#active) return;
        await this.#syncOne(profile, module, config);
      }
    }
  }

  async #syncOne(profile: string, module: NakoModule, config: AppConfig) {
    const id = `${profile}:${module.name}`;
    const { settings, error } = this.#check(profile, module, config);
    const state = config.modules?.[module.name]?.enabled ? JSON.stringify([settings, error]) : null;
    const running = this.#running.get(id);
    if ((running?.state ?? null) === state) return;
    if (running) this.#stopOne(id);
    if (state === null) return;
    const next: Running = { state, error, webhooks: new Map(), stops: [] };
    this.#running.set(id, next);
    if (error === null) {
      try {
        const started = await module.start(this.#context(profile, module, settings, next));
        if (started.stop) next.stops.push(started.stop);
        // Stopped while it was starting.
        if (this.#running.get(id) !== next) for (const stop of next.stops) stop();
      } catch (e) {
        for (const stop of next.stops.splice(0)) stop();
        next.webhooks.clear();
        next.error = message(e);
      }
    }
    if (next.error) await this.#notify(profile, `The ${module.title} module couldn't start: ${next.error}`);
  }

  #stopOne(id: string) {
    const running = this.#running.get(id);
    this.#running.delete(id);
    for (const stop of running?.stops.splice(0) ?? []) stop();
  }

  /** A profile's settings for a module, or why they can't be used. */
  #check(profile: string, module: NakoModule, config: AppConfig): { settings: Record<string, unknown>; error: string | null } {
    const fields = fieldsOf(module);
    const parsed = module.settings.safeParse(config.modules?.[module.name]?.settings ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const field = fields.find((f) => f.key === issue.path[0]);
      return { settings: {}, error: `${field?.label ?? (issue.path.join(".") || "Settings")}: ${issue.message}` };
    }
    const settings = parsed.data as Record<string, unknown>;
    const missing = fields.find((f) => f.kind === "secret" && !this.#deps.runtime.vault(profile).about(String(settings[f.key])));
    return { settings, error: missing ? `${missing.label}: there's no secret named ${String(settings[missing.key])}` : null };
  }

  /** What Portal's settings show for a profile. */
  async view(profile: string): Promise<ModuleView[]> {
    const config = await this.#deps.runtime.config.get(profile);
    return this.#deps.modules.map((module) => {
      const saved = config.modules?.[module.name];
      const enabled = saved?.enabled === true;
      const settings = Object.fromEntries(Object.entries(module.settings.shape).map(([key, schema]) => {
        const fallback = (schema as z.ZodType).safeParse(undefined);
        return [key, saved?.settings?.[key] ?? (fallback.success ? fallback.data : null)];
      }));
      const error = this.#running.get(`${profile}:${module.name}`)?.error ?? this.#check(profile, module, config).error;
      return { name: module.name, title: module.title, enabled, error: enabled ? error : null, fields: fieldsOf(module), settings };
    });
  }

  /** Saves a module's switch or settings and applies them now. A module that's on refuses settings that don't work. */
  async set(profile: string, name: string, change: { enabled?: boolean; settings?: Record<string, unknown> }): Promise<ModuleView[]> {
    const module = this.#deps.modules.find((m) => m.name === name);
    if (!module) throw new Error(`There is no module named "${name}"`);
    await this.#deps.runtime.config.update(profile, (draft) => {
      draft.modules = { ...draft.modules, [name]: { ...draft.modules?.[name], ...change } };
      const { error } = this.#check(profile, module, draft);
      if (error && draft.modules[name]?.enabled) throw new Error(error);
    });
    await this.sync();
    return this.view(profile);
  }

  /** The tools a profile's turned-on modules give the agent. */
  tools(profile: string, config: AppConfig): RegisteredTool[] {
    return this.#deps.modules.flatMap((module) => {
      if (!module.tools || !config.modules?.[module.name]?.enabled) return [];
      const { settings, error } = this.#check(profile, module, config);
      if (error) return [];
      const tools = module.tools(this.#actions(profile, module, settings));
      for (const tool of tools) {
        if (!tool.name.startsWith(`${module.name}_`)) throw new Error(`Module ${module.name}'s tool ${tool.name} must start with ${module.name}_`);
        Object.assign(tool, { deferred: true, source: `module:${module.name}` });
      }
      return tools;
    });
  }

  /** Answers one of Portal's own pages from a module that's on. */
  async call(profile: string, name: string, method: string, ...args: unknown[]): Promise<unknown> {
    const module = this.#deps.modules.find((m) => m.name === name);
    const config = await this.#deps.runtime.config.get(profile);
    if (!module || !config.modules?.[name]?.enabled) throw new Error(`${module?.title ?? name} is off`);
    const { settings, error } = this.#check(profile, module, config);
    if (error) throw new Error(error);
    const run = module.methods?.(this.#actions(profile, module, settings))[method];
    if (!run) throw new Error(`${module.title} has no ${method}`);
    return run(...args);
  }

  /** The prompt hints of a profile's turned-on modules for one chat, joined by blank lines. */
  async prompt(profile: string, config: AppConfig, chat: ModuleChat): Promise<string> {
    const hints: string[] = [];
    for (const module of this.#deps.modules) {
      if (!module.prompt || !config.modules?.[module.name]?.enabled) continue;
      const { settings, error } = this.#check(profile, module, config);
      if (error) continue;
      const hint = await module.prompt(this.#actions(profile, module, settings), chat);
      if (hint) hints.push(hint);
    }
    return hints.join("\n\n");
  }

  /** Hands a webhook to the module. With several profiles on, the one whose signature check passes takes it. */
  async webhook(name: string, path: string, request: Request): Promise<Response> {
    const handlers = [...this.#running].flatMap(([id, running]) => {
      const handler = id.endsWith(`:${name}`) ? running.webhooks.get(path) : undefined;
      return handler ? [handler] : [];
    });
    if (handlers.length === 0) return new Response("Not found", { status: 404 });
    const body = await request.arrayBuffer();
    let reply = new Response("Unauthorized", { status: 401 });
    for (const handler of handlers) {
      try {
        reply = await handler(new Request(request.url, { method: "POST", headers: request.headers, body }));
      } catch (error) {
        console.error(`modules: ${name}'s ${path} webhook failed:`, error);
        return new Response("Failed", { status: 500 });
      }
      if (reply.status !== 401) return reply;
    }
    return reply;
  }

  #context(profile: string, module: NakoModule, settings: Record<string, unknown>, running: Running): ModuleContext {
    const failed = (what: string) => (error: unknown) => console.error(`modules: ${module.name} (${profile}) ${what} failed:`, error);
    return {
      ...this.#actions(profile, module, settings),
      on: (event: ThreadEvent, handler) => {
        running.stops.push(this.#deps.runtime.onThread((signal: ThreadSignal) => {
          if (signal.event !== event || signal.profile !== profile) return;
          void (async () => handler({ session: signal.session, to: signal.to, outcome: signal.outcome }))().catch(failed(event));
        }));
      },
      webhook: (path, handler) => void running.webhooks.set(path, handler),
      every: (ms, handler) => {
        let busy = false;
        const timer = setInterval(() => {
          if (busy) return;
          busy = true;
          void handler().catch(failed("timer")).finally(() => { busy = false; });
        }, ms);
        running.stops.push(() => clearInterval(timer));
      },
    };
  }

  #actions(profile: string, module: NakoModule, settings: Record<string, unknown>): ModuleActions {
    const { runtime } = this.#deps;
    const profileHome = runtime.profileHome(profile);
    const secrets = new Set(fieldsOf(module).filter((f) => f.kind === "secret").map((f) => settings[f.key]));
    return {
      profile,
      profileHome,
      settings,
      store: this.#store(`${module.storePrefix ?? `module:${module.name}:`}${profile}:`),
      secret: (name) => {
        if (!secrets.has(name)) throw new Error(`Module ${module.name} has no setting naming the secret ${name}`);
        return runtime.vault(profile).get(name);
      },
      access: (list) => runtime.access.get(profile, list),
      env: (name) => process.env[name] ?? loadProfileEnv(profileHome)[name],
      isThread: async (session) => {
        const row = await runtime.store.getSession(session);
        return row?.source === "portal" && Boolean(row.chat_id);
      },
      sendToThread: (session, text, key, options) => this.#send(module.name, profile, session, text, key, options?.giveUpAfterMs ?? GIVE_UP_MS),
      startThread: (thread) => this.#startThread(module.name, profile, thread),
      judge: (ask) => this.#deps.judge(profile, ask),
      notify: (text) => this.#deps.notify(profile, text),
      post: (target, text) => this.#deps.post(profile, target, text),
      log: async (event) => {
        const { messageId, platform, channel } = event;
        if (messageId && (event.kind === "message" || event.kind === "sent")) {
          const known = await runtime.platformLog.message(profile, platform, channel, messageId);
          if (known.some((row) => row.message_id === messageId && row.kind === event.kind)) return;
        }
        await runtime.platformLog.record({ ...event, profile });
      },
    };
  }

  #store(prefix: string): ModuleStore {
    const { store } = this.#deps.runtime;
    return {
      get: async <T>(key: string) => {
        const raw = await store.getKv(prefix + key);
        return raw === null ? null : (JSON.parse(raw) as T);
      },
      set: (key, value) => store.setKv(prefix + key, JSON.stringify(value)),
      delete: (key) => store.deleteKv(prefix + key),
      list: async <T>(under: string) => (await store.kvWithPrefix(prefix + under))
        // kvWithPrefix matches with LIKE, where _ stands for any character.
        .filter((row) => row.key.startsWith(prefix + under))
        .map((row) => ({ key: row.key.slice(prefix.length), value: JSON.parse(row.value) as T })),
    };
  }

  #now() {
    return this.#deps.now?.() ?? Date.now();
  }

  async #notify(profile: string, text: string) {
    await this.#deps.notify(profile, text).catch((error: unknown) => console.error("modules: couldn't post to the inbox:", error));
  }

  async #send(module: string, profile: string, session: string, text: string, key: string, giveUpAfterMs: number) {
    const { store } = this.#deps.runtime;
    const id = digest(JSON.stringify([module, profile, key]));
    if (await store.getKv(SENT + id) || await store.getKv(OUTBOX + id)) return;
    const marker = `${module}:${id}`;
    const entry: OutboxEntry = { module, profile, session, text: `${text}\n\n(${marker})`, marker, since: this.#now(), giveUpAfterMs };
    await store.setKv(OUTBOX + id, JSON.stringify(entry));
    await this.#deliver(id);
  }

  /** Sends every message still waiting. */
  async flush(): Promise<void> {
    const { store } = this.#deps.runtime;
    for (const row of await store.kvWithPrefix(OUTBOX)) await this.#deliver(row.key.slice(OUTBOX.length));
    for (const row of await store.kvWithPrefix(SENT)) if (this.#now() - Number(row.value) > SENT_KEPT_MS) await store.deleteKv(row.key);
  }

  #deliver(id: string): Promise<void> {
    const sending = this.#sending.get(id);
    if (sending) return sending;
    const run = this.#deliverOnce(id)
      .catch((error: unknown) => console.error("modules: couldn't deliver a message:", error))
      .finally(() => this.#sending.delete(id));
    this.#sending.set(id, run);
    return run;
  }

  async #deliverOnce(id: string) {
    const { store } = this.#deps.runtime;
    const raw = await store.getKv(OUTBOX + id);
    if (!raw) return;
    const entry = OutboxSchema.parse(JSON.parse(raw));
    try {
      const live = await store.liveSession(entry.session);
      if (!live) throw new Error("that thread doesn't exist");
      if (!(await this.#chatHas(live, entry.marker))) {
        await this.#deps.portal("POST", `/sessions/${encodeURIComponent(live.id)}/messages`, { text: entry.text });
      }
    } catch (error) {
      if (this.#now() - entry.since < entry.giveUpAfterMs) return;
      await this.#deps.notify(entry.profile, `Thread ${entry.session} can't take messages (${message(error)}), so here is its message:\n\n${entry.text}`);
    }
    await store.setKv(SENT + id, String(this.#now()));
    await store.deleteKv(OUTBOX + id);
  }

  /** Whether any thread of this chat, live or handed off, holds the marker. */
  async #chatHas(session: { id: string; source: string; chat_id: string | null }, marker: string): Promise<boolean> {
    const row = await this.#deps.runtime.store.db.selectFrom("messages").innerJoin("sessions", "sessions.id", "messages.session_id").select("messages.id")
      .where((eb) => eb.or([
        eb("sessions.id", "=", session.id),
        eb.and([eb("sessions.source", "=", session.source), eb("sessions.chat_id", "=", session.chat_id ?? session.id)]),
      ]))
      .where("messages.content", "like", `%(${marker})%`).executeTakeFirst();
    return Boolean(row);
  }

  #startThread(module: string, profile: string, thread: Parameters<ModuleActions["startThread"]>[0]): Promise<string> {
    const id = digest(JSON.stringify([module, profile, thread.key]));
    const run = this.#starting.get(id) ?? this.#startOnce(id, module, profile, thread).finally(() => this.#starting.delete(id));
    this.#starting.set(id, run);
    return run;
  }

  async #startOnce(id: string, module: string, profile: string, thread: Parameters<ModuleActions["startThread"]>[0]): Promise<string> {
    const { store } = this.#deps.runtime;
    const raw = await store.getKv(THREAD + id);
    const saved = raw ? (JSON.parse(raw) as { at: number; session?: string }) : null;
    if (saved?.session) return saved.session;
    const marker = `${module}:${id}`;
    let session: string | undefined;
    if (saved) {
      // An earlier start whose answer was lost may have made it.
      session = (await store.db.selectFrom("messages").innerJoin("sessions", "sessions.id", "messages.session_id").select("sessions.id")
        .where("sessions.source", "=", "portal").where("sessions.started_at", ">=", saved.at / 1000 - 60)
        .where("messages.content", "like", `%(${marker})%`).orderBy("sessions.started_at").executeTakeFirst())?.id;
    } else {
      await store.setKv(THREAD + id, JSON.stringify({ at: this.#now() }));
    }
    if (!session) {
      const made = await this.#deps.portal("POST", "/sessions", {
        text: `${thread.text}\n\n(${marker})`, title: thread.title, preset: thread.preset, profile, archived: thread.archived ?? false, yolo: true,
      }) as { session?: string };
      if (!made.session) throw new Error("Portal returned no session id");
      session = made.session;
    }
    await store.setKv(THREAD + id, JSON.stringify({ at: saved?.at ?? this.#now(), session }));
    return session;
  }
}
