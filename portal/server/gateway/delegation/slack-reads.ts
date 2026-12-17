import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { SnapshotStore } from "../../../../agent/src/db/snapshots.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { ModulePolicy } from "../policy.ts";
import type { NakoRuntime, TurnRequest } from "../runtime.ts";
import { audience, permitsTeamReads, teamPreset } from "./policy.ts";
import type { Delegation } from "./types.ts";

const DAY = 86_400_000;
const PREFIX = "team-read:";
const digest = (item: unknown) => createHash("sha256").update(JSON.stringify(item)).digest("hex");
const query = z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N} ._-]+$/u);
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,79}$/);
type Read = { kind: "search_published"; query: string } | { kind: "invoice_read"; reference: string };
type Scope = {
  team: string; bot: string; user: string; authority: string; session: string; chat: string;
  thread: string | null; preset?: string; settings: string; read: Read;
};
type Decision = "once" | "always" | "deny" | "revoke";
type Ticket = {
  scope: Scope; id: string; event: string; message: number; expires: number;
  stage: "queued" | "posting" | "waiting" | "failed" | "resume" | "sending" | "done";
  length: number; update?: boolean; retryAt?: number; deadline: number;
  notice?: { channel: string; ts: string };
  decision?: Decision;
};
export type ReadClick = { user: string; channel: string; ts: string; id: string; decision: Decision };
export type ReadDelivery = {
  team: string; bot: string;
  active(): boolean;
  verify(user: string, channel?: string): Promise<boolean>;
  dm(user: string): Promise<string>;
  request(channel: string, id: string, text: string): Promise<string | null>;
  update(channel: string, ts: string, id: string, text: string, revoke: boolean): Promise<void>;
  reply(channel: string, thread: string | null, text: string): Promise<boolean>;
};

const failure = "I couldn't complete the requested read.";

// Bind only the routes that can receive this read, not unrelated settings or another user's grants.
function defaultRoutes(config: AppConfig) {
  const { model, fallback_model: fallback } = config;
  const route = (provider?: string) => {
    const custom = config.custom_providers?.find(p => p.slug === provider?.trim().toLowerCase());
    return [provider, custom?.base_url, custom?.key_id];
  };
  return [
    route(model?.provider), model?.default, model?.base_url, model?.api_key,
    route(fallback?.provider), fallback?.model, fallback?.base_url,
  ];
}

async function settings(runtime: NakoRuntime, config: AppConfig, kind: Read["kind"], preset?: string) {
  const routes = preset ? await runtime.facade.slackReadModel?.(config, preset) : defaultRoutes(config);
  if (!routes) throw Error();
  const { modules } = config;
  const erp = modules?.erp?.settings;
  return digest([modules?.slack?.settings?.my_account, authority(config, kind), preset, routes,
    kind === "invoice_read" && [modules?.erp?.enabled, erp?.mcp_enabled, erp?.api_url, erp?.client_id, erp?.client_secret]]);
}

function authority(config: AppConfig, kind: Read["kind"]) {
  const capabilities = config.slack?.capabilities;
  if (!capabilities?.enabled || (kind === "invoice_read" && !capabilities.invoice_read)) return;
  const owner = config.modules?.slack?.settings?.my_account;
  const id = capabilities.authorities?.[kind] ?? owner;
  return typeof id === "string" && /^[UW][A-Z0-9]+$/.test(id) ? id : undefined;
}

function description(scope: Scope) {
  const { read, user, chat, thread } = scope;
  const action = read.kind === "invoice_read" ? `invoice status and total for ${read.reference}` : `published excerpts matching “${read.query}”`;
  const channel = chat.split(":")[0]!;
  const target = channel.startsWith("D") ? `private DM ${channel}` : `everyone in ${channel}`;
  return `${user} requests ${action}. Share with the configured model and ${target}${thread ? ` (thread ${thread})` : ""}.`;
}

// A single compare-and-swap row is the grant, the Slack event high-water mark and the outbox.
// Never retry an ambiguous post. Reads and status updates can be repeated before the final claim.
async function save(runtime: NakoRuntime, key: string, previous: string | null, ticket: Ticket) {
  const { db } = runtime.store;
  const value = JSON.stringify(ticket);
  const write = previous === null
    ? db.insertInto("kv").values({ key, value }).onConflict(oc => oc.column("key").doNothing()).returning("key")
    : db.updateTable("kv").set({ value }).where("key", "=", key).where("value", "=", previous).returning("key");
  return await write.executeTakeFirst() ? value : null;
}

async function queue(runtime: NakoRuntime, scope: Scope, event: string, message: number, length: number) {
  const hash = digest({ ...scope, authority: undefined, settings: undefined, preset: undefined });
  const key = PREFIX + hash;
  const raw = await runtime.store.getKv(key);
  const old: Ticket | null = raw === null ? null : JSON.parse(raw);
  const now = Date.now();
  if (old && Number(event) <= Number(old.event)) return { status: "already handled" };
  const active = old && old.expires > now && old.scope.settings === scope.settings;
  const repeat = active && old.decision === "always" && !old.update;
  if (active) {
    if (old.decision === "deny" || old.decision === "revoke") return { status: "denied" };
    if (old.stage === "posting" || old.stage === "sending") return { status: "delivery unconfirmed; do not repeat" };
    if (old.stage !== "done" && old.deadline > now) return { status: "already pending" };
  }
  const ticket: Ticket = repeat ? { ...old, stage: "resume", message, length, event, retryAt: undefined, deadline: now + DAY } : {
    scope, id: `${hash}:${randomUUID()}`, message, length, event, stage: "queued", deadline: now + DAY, expires: now + DAY,
  };
  if (!await save(runtime, key, raw, ticket)) return { status: "already pending" };
  return { status: repeat ? "scheduled" : "approval pending", instruction: "I will automatically finish in this chat. No requester action needed. Do not retry." };
}

function invoice(modules: ModulePolicy | undefined, config: AppConfig, ctx: Delegation) {
  return modules?.delegatedTools?.(config, { ...ctx, grant: { erp: ["invoice_read"] } }).find(tool => tool.name === "erp_find_invoice");
}

export function threadLinkTools(runtime: NakoRuntime, request: TurnRequest, config: AppConfig) {
  const event = request.slackEvent;
  const access = event?.threadLinks;
  const { source, user_id: user, chat_id: chat, id } = request.session;
  if (!event?.internal || !access || source !== "slack" || !user || access.user !== user || access.channel !== chat?.split(":")[0] ||
      !config.slack?.thread_links?.some(rule => rule.team === event.team && rule.channel === access.channel &&
        rule.user === user && rule.source === access.source)) return [];
  return [defineTool({
    name: "find_my_slack_thread",
    description: "Find Slack links to the sender's own earlier messages. Use a distinctive literal phrase from their current request. Returns links only, not a complete search.",
    parameters: z.strictObject({ query: z.string().trim().min(3).max(100).regex(/^[\p{L}\p{N} .-]+$/u) }),
    execute: async (args, caller) => {
      const phrase = args.query.toLowerCase();
      if (caller.sessionId !== id || !event.length || !request.text.slice(-event.length).toLowerCase().includes(phrase)) {
        return { error: "Use a literal phrase from the current request." };
      }
      const rows = await runtime.platformLog.query({ platform: "slack", channel: access.source, user, kinds: ["message"], text: phrase, limit: 3 });
      return { links: await access.find(phrase, rows) };
    },
  })];
}

export function slackReadTools(ctx: Delegation, config: AppConfig, request: TurnRequest, modules: ModulePolicy | undefined,
  linkedDm: boolean, message: number | undefined, preset?: string): RegisteredTool[] {
  const event = request.slackEvent;
  const { runtime, sessionId } = ctx;
  const { user_id: user, chat_id: chat } = request.session;
  const thread = request.replyThread ?? (chat?.startsWith("D") ? null : event?.ts ?? null);
  const tools: RegisteredTool[] = [];
  const ask = async (read: Read, session: string) => {
    const approver = authority(config, read.kind);
    if (session !== sessionId || !user || !chat || !approver || user === approver || !event || !message) throw Error();
    const task = request.text.slice(-event.length);
    const supplied = read.kind === "invoice_read" ? task.match(/[A-Za-z0-9][A-Za-z0-9.-]*/g)?.some(word => word === read.reference || word === `${read.reference}.`)
      : task.toLowerCase().includes(read.query.toLowerCase());
    if (!supplied) return { error: "Use a literal phrase or reference from the current request." };
    await ctx.check();
    const scope = { team: event.team, bot: event.bot, user, authority: approver, session, chat, thread,
      preset, settings: await settings(runtime, config, read.kind, preset), read };
    if (!await authorized(runtime, config, scope)) throw Error();
    return queue(runtime, scope, event.ts, message, event.length);
  };
  const canAsk = (kind: Read["kind"]) => event && message && authority(config, kind) && authority(config, kind) !== user;
  if (linkedDm || canAsk("search_published")) tools.push(defineTool({
    name: "search_published",
    description: "Find excerpts in published document and Slack copies by literal phrase from the sender’s current request. Automatically requests approval outside a linked private DM. Use only for the sender's task.",
    parameters: z.strictObject({ query }),
    execute: async (args, caller) => {
      if (caller.sessionId !== sessionId) throw Error();
      if (linkedDm) return new SnapshotStore(runtime.database).searchPublished(args.query);
      return ask({ kind: "search_published", query: args.query }, caller.sessionId);
    },
  }));
  if (canAsk("invoice_read") && invoice(modules, config, ctx)) tools.push(defineTool({
    name: "erp_find_invoice",
    description: "Find invoice status and total by exact reference. Automatically requests approval. Use only a reference supplied by the sender.",
    parameters: z.strictObject({ reference }),
    execute: (args, caller) => ask({ kind: "invoice_read", reference: args.reference }, caller.sessionId),
  }));
  return tools;
}

async function status(ticket: Ticket, delivery: ReadDelivery) {
  const { notice, decision } = ticket;
  if (!notice || !decision) return;
  const label = { once: "Approved once", always: "Allowed", deny: "Denied", revoke: "Revoked" }[decision];
  await delivery.update(notice.channel, notice.ts, ticket.id,
    `${description(ticket.scope)}\n${label} until ${new Date(ticket.expires).toISOString()}.`, decision === "always");
}

async function authorized(runtime: NakoRuntime, config: AppConfig, scope: Scope) {
  const allowed = z.array(z.string()).parse(await runtime.access.get("slack-users"));
  if (!allowed.includes(scope.user) || !allowed.includes(scope.authority) || scope.authority !== authority(config, scope.read.kind) ||
      scope.user === scope.authority) return false;
  return scope.authority !== config.modules?.slack?.settings?.my_account ||
    z.array(z.string()).parse(await runtime.access.get("slack-admins")).includes(scope.authority);
}

export function slackReads(runtime: NakoRuntime, modules: ModulePolicy) {
  async function recipient(ticket: Ticket, delivery: ReadDelivery) {
    const { scope } = ticket;
    const { chat, session, user } = scope;
    const config = await new ConfigStore(runtime.store).get();
    const row = await runtime.findChat("slack", chat);
    if (!delivery.active()) throw Error();
    if (scope.team !== delivery.team || scope.bot !== delivery.bot || !config.slack?.capabilities?.enabled ||
        !row || row.id !== session || row.user_id !== user || row.hidden || row.archived || row.ended_at !== null || row.account_id !== "default" ||
        !z.array(z.string()).parse(await runtime.access.get("slack-users")).includes(user)) return;
    const who = await audience(runtime.store, config, "slack", chat, row.chat_type, user);
    if (!who || who === "owner" || !permitsTeamReads(config, who.accountId) || Math.min(ticket.deadline, ticket.expires) <= Date.now()) return;
    return { config, who };
  }

  // A changed read cannot authorize any more work, even if settings are restored before delivery.
  async function current(key: string, value: string, ticket: Ticket, delivery: ReadDelivery) {
    const target = await recipient(ticket, delivery);
    const { scope } = ticket;
    if (target && await authorized(runtime, target.config, scope) && scope.preset === teamPreset(target.config, target.who) &&
        await settings(runtime, target.config, scope.read.kind, scope.preset).catch(() => null) === scope.settings) return target.config;
    if (delivery.active()) await save(runtime, key, value, { ...ticket, decision: undefined, update: false, retryAt: undefined, stage: target ? "failed" : "done" });
  }

  async function decide(delivery: ReadDelivery, click: ReadClick) {
    const key = PREFIX + click.id.split(":")[0];
    const { decision, user } = click;
    // Revocation can race the worker's lease or status update. Never lose it to that CAS.
    for (;;) {
      const raw = await runtime.store.getKv(key);
      if (!raw) return;
      const ticket: Ticket = JSON.parse(raw);
      if (ticket.scope.team !== delivery.team || ticket.scope.bot !== delivery.bot || click.id !== ticket.id ||
          user !== ticket.scope.authority || click.channel !== ticket.notice?.channel || click.ts !== ticket.notice.ts) return;
      if (decision === "revoke") {
        if (ticket.decision !== "always") return;
      } else {
        if (ticket.stage !== "waiting" || ticket.expires <= Date.now()) return;
        if (!await delivery.verify(user) || await delivery.dm(user) !== click.channel) return;
        if (!await current(key, raw, ticket, delivery)) return;
      }
      const next: Ticket = { ...ticket, decision, deadline: Date.now() + DAY, update: true, retryAt: undefined, stage: decision === "revoke" ? "done" : "resume",
        expires: decision === "always" ? Date.now() + 30 * DAY : Math.min(ticket.expires, Date.now() + DAY) };
      if (await save(runtime, key, raw, next)) return;
    }
  }

  async function resume(ticket: Ticket, check: () => Promise<void>, config: AppConfig) {
    if (ticket.decision === "deny") return "The requested read was denied. I didn't access the data.";
    if (ticket.decision !== "once" && ticket.decision !== "always") throw Error();
    const { read, user, session, preset } = ticket.scope;
    const original = await runtime.store.db.selectFrom("messages").select("content").where("session_id", "=", session)
      .where("id", "=", ticket.message).where("role", "=", "user").where("sender_type", "=", "user").where("sender_id", "=", user).executeTakeFirst();
    if (!original?.content || !runtime.facade.finishSlackRead) throw Error();
    await check();
    let result: unknown;
    if (read.kind === "search_published") result = await new SnapshotStore(runtime.database).searchPublished(read.query);
    else {
      const tool = invoice(modules, config, { runtime, requester: `slack:${user}`, sessionId: session, grant: {}, check });
      if (!tool) throw Error();
      result = await tool.execute(tool.parameters.parse({ reference: read.reference }), {
        sessionId: session, accountId: "default", restricted: true, rootHome: "", cwd: "",
      });
    }
    await check();
    return runtime.facade.finishSlackRead(config, preset, JSON.stringify({ task: original.content.slice(-ticket.length), read, result }), check);
  }

  async function dispatch(key: string, value: string, ticket: Ticket, delivery: ReadDelivery) {
    const { scope } = ticket;
    const channel = scope.chat.split(":")[0]!;
    if (ticket.update) {
      if (ticket.decision !== "revoke" && !await current(key, value, ticket, delivery)) return;
      await status(ticket, delivery);
      const updated = { ...ticket, update: false };
      const saved = await save(runtime, key, value, updated);
      if (!saved) return;
      value = saved;
      ticket = updated;
    }
    if (ticket.expires <= Date.now() || !["queued", "resume", "failed"].includes(ticket.stage)) return;
    if (runtime.activeTurnsFor("slack").some(t => t.session === scope.session)) return;
    const lease = await save(runtime, key, value, { ...ticket, retryAt: Date.now() + 120_000 });
    if (!lease) return;
    const reply = async (text: string) => {
      const claimed = await save(runtime, key, lease, { ...ticket, stage: "sending" });
      if (!claimed) return;
      const sent = await delivery.reply(channel, scope.thread, text);
      await save(runtime, key, claimed, sent ? { ...ticket, stage: "done" } : { ...ticket, retryAt: Date.now() + 60_000 });
    };
    if (ticket.stage === "failed") {
      if (await delivery.verify(scope.user, channel) && await recipient(ticket, delivery)) await reply(failure);
      else if (delivery.active()) await save(runtime, key, lease, { ...ticket, stage: "done" });
      return;
    }
    const check = async () => {
      if (!await current(key, lease, ticket, delivery) || await runtime.store.getKv(key) !== lease) throw Error();
    };
    const config = await current(key, lease, ticket, delivery);
    if (!config) return;
    const verified = async () => await delivery.verify(scope.user, channel) && await delivery.verify(scope.authority);
    if (!await verified()) return;
    if (ticket.stage === "queued") {
      const dm = await delivery.dm(scope.authority);
      await check();
      const claimed = await save(runtime, key, lease, { ...ticket, stage: "posting" });
      if (!claimed) return;
      const text = `${description(scope)}\nDecide by ${new Date(ticket.expires).toISOString()}. Always allows this exact read here for 30 days, revocable below.`;
      const ts = await delivery.request(dm, ticket.id, text);
      await save(runtime, key, claimed, ts ? { ...ticket, stage: "waiting", notice: { channel: dm, ts } }
        : { ...ticket, retryAt: Date.now() + 60_000 });
      return;
    }
    const text = await resume(ticket, check, config).catch(() => failure);
    if (!await verified()) return;
    await check();
    await reply(text);
  }

  let nextReview = 0;
  async function flush(delivery: ReadDelivery) {
    const reviewWaiting = Date.now() >= nextReview;
    if (reviewWaiting) nextReview = Date.now() + 30_000;
    const work = await runtime.store.db.selectFrom("kv").select(["key", "value"]).where("key", "like", `${PREFIX}%`)
      .where(eb => eb.or([eb("value", "like", '%"stage":"queued"%'), eb("value", "like", '%"stage":"resume"%'),
        ...(reviewWaiting ? [eb("value", "like", '%"stage":"waiting"%')] : []),
        eb("value", "like", '%"stage":"failed"%'), eb("value", "like", '%"update":true%')])).execute();
    for (const { key, value } of work) {
      if (!delivery.active()) return;
      const ticket: Ticket = JSON.parse(value);
      if (ticket.scope.team !== delivery.team || ticket.scope.bot !== delivery.bot) continue;
      if (ticket.deadline <= Date.now() || (ticket.retryAt && ticket.retryAt > Date.now())) continue;
      try {
        if (ticket.stage === "waiting") await current(key, value, ticket, delivery);
        else await dispatch(key, value, ticket, delivery);
      } catch {
        if (!delivery.active()) return;
        console.error("slack: read delivery unavailable");
        await save(runtime, key, value, { ...ticket, retryAt: Date.now() + 60_000 });
      }
    }
  }
  return { decide, flush };
}
