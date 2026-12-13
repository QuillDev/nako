/** Runs the modules each profile has turned on, and carries out what they ask of the core. */
import { channelNameKey } from "../../../../agent/src/db/gateway-view.ts";
import type { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type AppConfig, loadProfileEnv } from "../../../../agent/src/config/index.ts";
import type { NakoRuntime, ThreadSignal, TurnSink } from "../runtime.ts";
import { chatLiveness } from "../desktops/reaper.ts";
import type { PortalApiCall } from "../tools/groups.ts";
import type { RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { ChatConnector, ChatTarget, FieldKind, ModuleActions, ModuleChat, ModuleContext, ModuleStore, NakoModule, ThreadEvent } from "./api.ts";

const SYNC_MS = 5_000;
const FLUSH_MS = 60_000;
const GIVE_UP_MS = 60 * 60_000;
const SENT_KEPT_MS = 90 * 24 * 60 * 60_000;
const OUTBOX = "module-outbox:";
const SENT = "module-sent:";
const THREAD = "module-thread:";

const OutboxSchema = z.object({
  module: z.string(), profile: z.string(), session: z.string(), text: z.string(), marker: z.string(),
  since: z.number(), giveUpAfterMs: z.number(), notifyOnly: z.boolean().optional(),
});
type OutboxEntry = z.infer<typeof OutboxSchema>;

type Account = { id: string; label: string };
type Destination = { target: string; label: string };
export type ModuleField = { key: string; label: string; kind: FieldKind; setup_prompt?: string; destinations?: Destination[]; accounts?: Account[] };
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
  /** Modules this process never starts, like Discord under --no-discord. */
  off?: readonly string[];
  noDocSync?: boolean;
  now?: () => number;
};

type Running = {
  /** What it was started with; a change stops it and starts it again. */
  state: string;
  error: string | null;
  webhooks: Map<string, (request: Request) => Promise<Response>>;
  connectors: Map<string, ChatConnector>;
  /** What the context registered: timers, thread events, connectors. */
  stops: Array<() => void>;
  /** What the module's start returned; a handover calls `suspend` instead of `stop`. */
  module?: { stop?: () => void; suspend?: () => unknown };
};

/** Connectors by `<profile>:<module>`. */
type Retired = Array<[string, Map<string, ChatConnector>]>;

/** What a handover carries from one Nako's modules to the next one's, by `<profile>:<module>`. */
export type HandedOver = Record<string, unknown>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const logged = (error: unknown) => console.error("modules:", error);
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

function validReference(vault: () => SecretsVault, name: unknown) {
  if (name === null || name === undefined || name === "") return true;
  if (typeof name !== "string" || name !== name.trim()) return false;
  try { return Boolean(vault().about(name)); } catch { return false; }
}

export function secretError(module: NakoModule, settings: Record<string, unknown>, vault: () => SecretsVault) {
  const invalid = fieldsOf(module).find((f) => f.kind === "secret" && !validReference(vault, settings[f.key]));
  return invalid ? `${invalid.label}: select an existing vault secret` : null;
}

function fieldsOf(module: NakoModule, destinations?: Destination[], accounts?: Account[]): ModuleField[] {
  return Object.entries(module.settings.shape).map(([key, schema]) => {
    const meta = schema.meta() as { label?: string; kind?: FieldKind; destinations?: boolean; setupPrompt?: string } | undefined;
    const field: ModuleField = { key, label: meta?.label ?? key, kind: meta?.kind ?? "text" };
    const prompt = meta?.setupPrompt?.trim();
    if (prompt) field.setup_prompt = prompt;
    if (meta?.destinations && destinations) field.destinations = destinations;
    if (key === "my_account" && accounts) field.accounts = accounts;
    return field;
  });
}

/**
 * Queues a message whose text already ends with `(marker)` for a module's outbox, unless it is
 * queued or sent already; the next flush delivers it unless the thread already holds the marker.
 */
export async function queueMarked(store: Pick<NakoRuntime["store"], "getKv" | "setKv">, entry: Omit<OutboxEntry, "giveUpAfterMs">): Promise<void> {
  const id = digest(JSON.stringify([entry.module, entry.profile, `marker:${entry.marker}`]));
  if (await store.getKv(SENT + id) || await store.getKv(OUTBOX + id)) return;
  await store.setKv(OUTBOX + id, JSON.stringify({ ...entry, giveUpAfterMs: GIVE_UP_MS } satisfies OutboxEntry));
}

/** A module reaches only the old keys named after it, like Slack's `slack-reply:` and `slack_names:`. */
function legacyKey(module: NakoModule, key: string): string {
  if (!key.startsWith(module.name)) throw new Error(`Module ${module.name} can't read the key ${key}`);
  return key;
}

/** The kv rows under `prefix`, as JSON values. */
export function prefixedStore(store: Pick<NakoRuntime["store"], "getKv" | "setKv" | "deleteKv" | "kvWithPrefix">, prefix: string): ModuleStore {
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

export class ModuleHost {
  readonly #deps: ModuleHostDeps;
  readonly #running = new Map<string, Running>();
  readonly #starting = new Map<string, Promise<string>>();
  readonly #sending = new Map<string, Promise<void>>();
  #active = false;
  #handedOver: HandedOver = {};
  /** Connectors of modules a handover suspended; this Nako still sends through them while it finishes its turns. */
  #retired: Retired = [];
  #timers: ReturnType<typeof setInterval>[] = [];
  #syncing: Promise<void> = Promise.resolve();

  constructor(deps: ModuleHostDeps) {
    this.#deps = deps;
  }

  /** Only the newest Nako of a handover chain starts its modules, with what the Nako before it handed over. */
  start(handedOver: HandedOver = {}) {
    if (this.#active) return;
    this.#active = true;
    this.#handedOver = { ...handedOver };
    this.#retired = [];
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

  /**
   * Stops every module for a handover; what each module's `suspend` returned goes to the next Nako.
   * A suspended module's connectors stay reachable, so turns still finishing here can send.
   */
  suspend(): HandedOver {
    const handed: HandedOver = {};
    const retired: Retired = [];
    for (const [id, running] of this.#running) {
      const suspend = running.module?.suspend;
      if (!suspend) continue;
      running.module = undefined;
      const state = suspend();
      if (state !== null && state !== undefined) handed[id] = state;
      if (running.connectors.size > 0) retired.push([id, new Map(running.connectors)]);
    }
    this.stop();
    this.#retired = retired;
    return handed;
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
    const on = config.modules?.[module.name]?.enabled && !this.#deps.off?.includes(module.name);
    const state = on ? JSON.stringify([settings, error]) : null;
    const running = this.#running.get(id);
    if ((running?.state ?? null) === state) return;
    if (running) this.#stopOne(id);
    if (state === null) return;
    const next: Running = { state, error, webhooks: new Map(), connectors: new Map(), stops: [] };
    this.#running.set(id, next);
    if (error === null) {
      try {
        next.module = await module.start(this.#context(profile, module, settings, next));
        // Stopped while it was starting.
        if (this.#running.get(id) !== next) this.#release(next);
      } catch (e) {
        this.#release(next);
        next.webhooks.clear();
        next.error = message(e);
      }
    }
    if (next.error) await this.#notify(profile, `The ${module.title} module couldn't start: ${next.error}`);
  }

  #stopOne(id: string) {
    const running = this.#running.get(id);
    this.#running.delete(id);
    if (running) this.#release(running);
  }

  #release(running: Running) {
    const module = running.module;
    running.module = undefined;
    module?.stop?.();
    for (const stop of running.stops.splice(0)) stop();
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
    const error = secretError(module, settings, () => this.#deps.runtime.vault(profile)) ?? module.validate?.(this.#actions(profile, module, settings), config);
    return { settings, error: error ?? null };
  }

  /** Alerts never use a different profile's connection, even when this profile turns its own off. */
  #connectors(profile: string) {
    const connectors = new Map<string, { title: string; connector: ChatConnector }>();
    for (const module of this.#deps.modules) {
      const running = this.#running.get(`${profile}:${module.name}`);
      if (!running?.module) continue;
      for (const [platform, connector] of running.connectors) connectors.set(platform, { title: module.title, connector });
    }
    return connectors;
  }

  async account(profile: string, name: string, value: string): Promise<Account> {
    const module = this.#deps.modules.find((m) => m.name === name);
    if (!module?.account) throw new Error("This module has no personal account");
    const id = value.trim();
    if (!id || !module.settings.shape.my_account.safeParse(id).success) throw new Error(`Enter a valid ${module.title} user ID`);
    const label = await module.account(this.#actions(profile, module, {}), id);
    return { id, label: `${label} · ${id}` };
  }

  async #accounts(profile: string, module: NakoModule, current: unknown): Promise<Account[]> {
    const users = new Map<string, string>();
    if (typeof current === "string" && current) {
      const saved = await this.#actions(profile, module, {}).store.get<Account>("my-account");
      if (saved?.id === current) users.set(current, saved.label);
    }
    const known = await this.#deps.runtime.store.db.selectFrom("sessions").select(["user_id", "display_name"])
      .where("profile_name", "=", profile).where("source", "=", module.name).where("hidden", "=", 0)
      .where("user_id", "is not", null).orderBy("started_at", "desc").execute();
    for (const { user_id: id, display_name: display } of known) {
      if (!id || users.has(id) || !module.settings.shape.my_account.safeParse(id).success) continue;
      users.set(id, display?.trim() ? `${display.trim()} · ${id}` : id);
    }
    if (typeof current === "string" && current && !users.has(current)) users.set(current, current);
    return Array.from(users, ([id, label]) => ({ id, label }));
  }

  async #destinations(profile: string, config: AppConfig): Promise<Destination[]> {
    const connectors = this.#connectors(profile);
    if (!connectors.size) return [];
    const chats = await this.#deps.runtime.store.db.selectFrom("sessions").select(["source", "chat_id", "display_name", "user_id"])
      .where("profile_name", "=", profile).where("source", "in", [...connectors.keys()]).where("chat_type", "=", "dm")
      .where("ended_at", "is", null).where("hidden", "=", 0).orderBy("started_at", "desc").execute();
    const targets = new Map<string, string>();
    for (const [platform, { title, connector }] of connectors) {
      if (connector.directMessage && config.modules?.[platform]?.settings?.my_account) targets.set(`${platform}:me`, `${title} · DM me`);
    }
    for (const chat of chats) {
      const { title, connector } = connectors.get(chat.source)!;
      const channel = chat.chat_id && connector.dmChannel?.(chat.chat_id);
      if (!channel) continue;
      const target = `${chat.source}:${channel}`;
      if (!targets.has(target)) targets.set(target, `${title} · ${chat.display_name?.trim() || chat.user_id || channel}`);
    }
    return Array.from(targets, ([target, label]) => ({ target, label }));
  }

  /** What Portal's settings show for a profile. */
  async view(profile: string): Promise<ModuleView[]> {
    const config = await this.#deps.runtime.config.get(profile);
    const destinations = await this.#destinations(profile, config);
    return Promise.all(this.#deps.modules.map(async (module) => {
      const saved = config.modules?.[module.name];
      const enabled = saved?.enabled === true;
      const settings = Object.fromEntries(Object.entries(module.settings.shape).map(([key, schema]) => {
        const field = schema as z.ZodType;
        if (field.meta()?.kind === "secret" && !validReference(() => this.#deps.runtime.vault(profile), saved?.settings?.[key])) return [key, null];
        const fallback = field.safeParse(undefined);
        return [key, saved?.settings?.[key] ?? (fallback.success ? fallback.data : null)];
      }));
      const error = this.#running.get(`${profile}:${module.name}`)?.error ?? this.#check(profile, module, config).error;
      const accounts = module.account ? await this.#accounts(profile, module, settings.my_account) : undefined;
      return { name: module.name, title: module.title, enabled, error: enabled ? error : null, fields: fieldsOf(module, destinations, accounts), settings };
    }));
  }

  /** Saves a module's switch or settings and applies them now. A module that's on refuses settings that don't work. */
  async set(profile: string, name: string, change: { enabled?: boolean; settings?: Record<string, unknown> }): Promise<ModuleView[]> {
    const module = this.#deps.modules.find((m) => m.name === name);
    if (!module) throw new Error(`There is no module named "${name}"`);
    if (module.account && change.settings && Object.hasOwn(change.settings, "my_account")) {
      const id = change.settings.my_account;
      if (typeof id !== "string") throw new Error("Select an account or clear the selection");
      if (id) {
        const account = await this.account(profile, name, id);
        await this.#actions(profile, module, {}).store.set("my-account", account);
        change = { ...change, settings: { ...change.settings, my_account: account.id } };
      }
    }
    await this.#deps.runtime.config.update(profile, (draft) => {
      if (change.settings) {
        const invalid = secretError(module, change.settings, () => this.#deps.runtime.vault(profile));
        if (invalid) throw new Error(invalid);
        const before = draft.modules?.[name]?.settings ?? {};
        const settings = Object.fromEntries(Object.entries(before).filter(([key]) => !Object.hasOwn(module.settings.shape, key)));
        for (const field of fieldsOf(module)) {
          if (Object.hasOwn(change.settings, field.key)) settings[field.key] = change.settings[field.key];
        }
        change = { ...change, settings };
      }
      draft.modules = { ...draft.modules, [name]: { ...draft.modules?.[name], ...change } };
      const { error } = this.#check(profile, module, draft);
      if (error && draft.modules[name]?.enabled) throw new Error(error);
    });
    await this.sync();
    return this.view(profile);
  }

  mcp(profile: string, config: AppConfig) {
    return this.#deps.modules.flatMap((module) => {
      const saved = config.modules?.[module.name];
      if (!module.mcp || !saved) return [];
      const { settings, error } = this.#check(profile, module, config);
      return [module.mcp(this.#actions(profile, module, settings), config, Boolean(saved.enabled && !error))];
    });
  }

  /** The tools a profile's turned-on modules give the agent. */
  tools(profile: string, config: AppConfig): RegisteredTool[] {
    return this.#deps.modules.flatMap((module) => {
      if (!module.tools || !config.modules?.[module.name]?.enabled) return [];
      const { settings, error } = this.#check(profile, module, config);
      if (error) return [];
      const tools = module.tools(this.#actions(profile, module, settings));
      for (const tool of tools) {
        const legacyDesktop = module.name === "desktops" && tool.name === "desktop";
        if (!legacyDesktop && !tool.name.startsWith(`${module.name}_`)) throw new Error(`Module ${module.name}'s tool ${tool.name} must start with ${module.name}_`);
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
    const run = module.methods?.(this.#actions(profile, module, settings), config)[method];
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
    const { runtime } = this.#deps;
    return {
      ...this.#actions(profile, module, settings),
      noDocSync: this.#deps.noDocSync,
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
      connect: (platform, connector) => {
        running.connectors.set(platform, connector);
        if (connector.channelName) this.#deps.runtime.gatewayView.nameChannels(platform, (channel) => this.#connector(platform, profile)?.channelName?.(channel) ?? Promise.resolve(null));
        running.stops.push(() => running.connectors.delete(platform));
        return { bot: (id) => this.#deps.runtime.gatewayView.knowBot(platform, id) };
      },
      inbound: (inbound, sink) => this.#deps.runtime.handleInbound({ ...inbound, profile }, sink),
      chats: {
        accept: (inbound, sink) => this.#deps.runtime.acceptInbound({ ...inbound, profile }, sink),
        record: (inbound) => this.#deps.runtime.recordInbound({ ...inbound, profile }),
        find: (platform, chatId) => this.#deps.runtime.findChat(platform, chatId, profile),
        ensure: (platform, chatId, options) => this.#deps.runtime.ensureChat(platform, chatId, { ...options, profile }),
      },
      kv: {
        get: (key) => this.#deps.runtime.store.getKv(legacyKey(module, key)),
        set: (key, value) => this.#deps.runtime.store.setKv(legacyKey(module, key), value),
      },
      // Read when asked: the agent is wired in after the host is built.
      get judgeSlack() {
        const { facade } = runtime;
        return facade.judgeSlack && ((input: Parameters<NonNullable<typeof facade.judgeSlack>>[1]) => facade.judgeSlack!(profile, input));
      },
      votes: {
        cast: (vote) => this.#deps.runtime.votes.cast({ ...vote, profile }),
        retract: (...args) => this.#deps.runtime.votes.retract(...args),
        rememberSent: (...args) => this.#deps.runtime.votes.rememberSent(...args),
      },
      resumed: <T>() => {
        const id = `${profile}:${module.name}`;
        const state = this.#handedOver[id];
        delete this.#handedOver[id];
        return (state ?? null) as T | null;
      },
    };
  }

  /** The running connector for a platform: the profile's own, else any profile's. */
  #connector(platform: string, profile?: string): ChatConnector | undefined {
    const all: Retired = [...[...this.#running].map(([id, r]): Retired[number] => [id, r.connectors]), ...this.#retired];
    const own = profile ? all.find(([id, c]) => id.startsWith(`${profile}:`) && c.has(platform)) : undefined;
    return (own ?? all.find(([, c]) => c.has(platform)))?.[1].get(platform);
  }

  logSources(profile: string) {
    const sources = Array.from(this.#connectors(profile), ([id, { title }]) => ({ id, label: title }));
    for (const module of this.#deps.modules) {
      if (module.logSource && this.#running.get(`${profile}:${module.name}`)?.module) sources.push(module.logSource);
    }
    return sources.toSorted((a, b) => a.label.localeCompare(b.label));
  }

  /** The chat platforms modules connect right now. */
  platforms(): string[] {
    const names = new Set<string>();
    for (const running of this.#running.values()) for (const name of running.connectors.keys()) names.add(name);
    for (const [, connectors] of this.#retired) for (const name of connectors.keys()) names.add(name);
    return [...names];
  }

  /** Sends to a platform a module connects; what the connector returns comes back. */
  deliver(platform: string, profile: string | undefined, to: ChatTarget, text: string, blocks?: Array<Record<string, unknown>>): Promise<unknown> {
    if (to.chatId === "me") return this.#dmMe(platform, profile ?? this.#deps.runtime.profile, text, blocks);
    const connector = this.#connector(platform, profile);
    if (!connector) throw new Error(`${platform} isn't connected`);
    return connector.deliver(to, text, blocks);
  }

  async #dmMe(platform: string, profile: string, text: string, blocks?: Array<Record<string, unknown>>) {
    const config = await this.#deps.runtime.config.get(profile);
    const saved = config.modules?.[platform];
    const id = saved?.settings?.my_account;
    const connector = this.#connectors(profile).get(platform)?.connector;
    if (!saved?.enabled || !connector?.directMessage || typeof id !== "string" || !id) throw new Error(`Set My account in ${platform} first`);
    const chatId = await connector.directMessage(id);
    return connector.deliver({ chatId }, text, blocks);
  }

  /** A channel's or thread's recent messages from a platform a module connects; null when it isn't connected or can't say. */
  history(platform: string, profile: string, channel: string, thread: string | undefined, limit: number): Promise<unknown[]> | null {
    return this.#connector(platform, profile)?.history?.(channel, thread, limit) ?? null;
  }

  /** Where a turn in a module's chat replies when no message started it (a resume, a finished process). */
  sink(platform: string, profile: string | undefined, chatId: string, replyThread?: string | null): TurnSink | undefined {
    return this.#connector(platform, profile)?.sink(chatId, replyThread);
  }

  /** Whether any module limits this chat to guest tools. Asked even with the module off, so turning it off never widens a guest chat. */
  async restricted(profile: string, config: AppConfig, chat: ModuleChat): Promise<boolean> {
    for (const module of this.#deps.modules) {
      if (!module.restricted) continue;
      const { settings } = this.#check(profile, module, config);
      if (await module.restricted(this.#actions(profile, module, settings), chat)) return true;
    }
    return false;
  }

  #actions(profile: string, module: NakoModule, settings: Record<string, unknown>): ModuleActions {
    const { runtime } = this.#deps;
    const profileHome = runtime.profileHome(profile);
    const secrets = new Set(fieldsOf(module).filter((f) => f.kind === "secret").map((f) => settings[f.key]));
    return {
      profile,
      profileHome,
      rootHome: runtime.rootHome,
      chatLiveness: chatLiveness(runtime.store, profile),
      settings,
      store: prefixedStore(runtime.store, `${module.storePrefix ?? `module:${module.name}:`}${profile}:`),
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
      sendToThread: (session, text, key, options) => this.#send(module.name, profile, session, text, key, options),
      startThread: (thread) => this.#startThread(module.name, profile, thread),
      judge: (ask) => this.#deps.judge(profile, ask),
      config: () => runtime.config.get(profile),
      notify: (text) => this.#deps.notify(profile, text),
      post: async (target, text) => {
        const [platform, ...rest] = target.split(":");
        if (platform === "portal") return this.#deps.post(profile, target, text);
        const own = this.#connectors(profile).get(platform!);
        if (!own) throw new Error(`${platform} isn't connected for this profile`);
        await this.deliver(platform!, profile, { chatId: rest.join(":") || null }, text);
      },
      log: async ({ channelName, ...event }) => {
        const { messageId, platform, channel } = event;
        if (messageId && (event.kind === "message" || event.kind === "sent")) {
          const known = await runtime.platformLog.message(profile, platform, channel, messageId);
          if (known.some((row) => row.message_id === messageId && row.kind === event.kind)) return;
        }
        if (channelName) await runtime.store.setKv(channelNameKey(profile, platform, channel), channelName);
        await runtime.platformLog.record({ ...event, profile });
      },
    };
  }

  #now() {
    return this.#deps.now?.() ?? Date.now();
  }

  async #notify(profile: string, text: string) {
    await this.#deps.notify(profile, text).catch((error: unknown) => console.error("modules: couldn't post to the inbox:", error));
  }

  async #send(module: string, profile: string, session: string, text: string, key: string, { giveUpAfterMs = GIVE_UP_MS, notifyOnly }: Parameters<ModuleActions["sendToThread"]>[3] = {}) {
    const { store } = this.#deps.runtime;
    const id = digest(JSON.stringify([module, profile, key]));
    if (await store.getKv(SENT + id) || await store.getKv(OUTBOX + id)) return;
    const marker = `${module}:${id}`;
    const entry: OutboxEntry = { module, profile, session, text: `${text}\n\n(${marker})`, marker, since: this.#now(), giveUpAfterMs, notifyOnly };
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
        if (entry.notifyOnly) await this.#deps.post(entry.profile, `portal:${live.id}`, entry.text);
        else await this.#deps.portal("POST", `/sessions/${encodeURIComponent(live.id)}/messages`, { text: entry.text });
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
