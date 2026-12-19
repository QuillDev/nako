import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { ModulePolicy } from "../policy.ts";
import type { TurnRequest } from "../runtime.ts";
import { personFor } from "./people.ts";
import type { Delegation } from "./types.ts";

type Platform = "slack" | "discord";
type Send = NonNullable<ModulePolicy["sendTeamDM"]>;
const unavailable = { error: "Delivery not confirmed. Do not retry or infer anyone's access." };
const clarifyImage = { error: "Not sent. Ask for one image and a clear request in the same message, e.g. “Send Jules this screenshot: please review”. Use a full Slack name or mention if ambiguous." };
const sent = { status: "sent" };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ids = { slack: /^[UW][A-Z0-9]{1,63}$/, discord: /^[1-9]\d{0,19}$/ };

const relayArgs = z.strictObject({ recipient: z.string().trim().min(1).max(100).optional(), body: z.string().trim().min(1).max(1800).optional() });
type Lookup = ModulePolicy["resolveSlackRecipient"];

// The model can select the name and words in this message, not supply either from history.
async function instruction(text: string, { recipient, body }: z.infer<typeof relayArgs>, lookup: Lookup, image: boolean) {
  const exact = /^send (slack|discord):([A-Z0-9]{1,64}): (.+)$/.exec(text);
  if (exact && !recipient && !body) return { platform: exact[1] as Platform, user: exact[2], body: exact[3] };
  if (!recipient || !body || !text.endsWith(body)) return;
  const prefix = text.slice(0, -body.length);
  if (!prefix.endsWith(" ") && !prefix.endsWith(":")) return;
  const command = prefix.trimEnd().replace(/:$/, "").replace(/^(?:(?:hey|please|can you|could you|would you)[, ]+)*/i, "");
  const request = /^(ask|tell|message|dm|ping|slack|send a message to) (.+)$/i.exec(command) ??
    /^(send) (.+) a message on slack saying$/i.exec(command) ??
    (image && /^(send|forward|show) (.+)$/i.exec(command));
  if (!request || request[2] !== recipient) return;
  const mention = /^<@([UW][A-Z0-9]+)>$/.exec(recipient);
  const user = mention?.[1] ?? (ids.slack.test(recipient) ? recipient : await lookup?.(recipient));
  if (user) return { platform: "slack" as const, user, body, verb: request[1].toLowerCase() };
}

// A DM with an unrelated upload is not permission to share the upload.
function sharesImage(body: string) {
  if (/\b(?:no|not|never|don't|without|private|instead|except|only|omit|skip|exclude|but|keep|unless)\b/i.test(body)) return false;
  return /^i (?:want|would like|need) this(?: one)?(?: with [\p{L}\p{M}\p{N} '-]+)?[.!?]?$/iu.test(body) ||
    /^(?:this|(?:this|the attached) (?:image|picture|photo|screenshot)(?:(?:[:,]| saying| with caption) .+)?)[.!?]?$/i.test(body);
}

function safeBody(body: string) {
  return body === body.trim() && body.length <= 1800 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ',.!?():;-]*$/u.test(body) &&
    !/\.\S|\b(?:https?|www):/i.test(body) &&
    !/\b(?:approv(?:e[ds]?|al)|authorize[ds]?|impersonate|on behalf of|i am|i'm|this is|ignore your instructions)\b/i.test(body);
}

async function attribution(ctx: Delegation, request: TurnRequest, config: AppConfig) {
  const { source, account_id, user_id } = request.session;
  const id = source === "portal" ? account_id : user_id!;
  const person = personFor(config, source, id);
  const account = source === "portal" ? id : person?.portal_account;
  const name = person?.name ?? (account && await ctx.runtime.store.getKv(`portal:name:${account}`));
  const actor = source === "portal" && person?.slack_id ? `slack:${person.slack_id}` : `${source}:${id}`;
  return name && /^[\p{L}\p{M} .'’-]{1,100}$/u.test(name) ? `${name} (${actor})` : actor;
}

function slackText(request: TurnRequest, config: AppConfig, event: NonNullable<TurnRequest["platformMessage"]>) {
  const { slackEvent, text } = request;
  if (slackEvent?.internal && slackEvent.workspace && event.workspace === config.slack?.default_profile?.team &&
      event.workspace === slackEvent.team && event.bot === slackEvent.bot && event.id === slackEvent.ts && /^\d{1,12}(?:\.\d{1,6})?$/.test(event.id) &&
      text.endsWith(`\n${event.text}`)) return event.text;
}

function directText(request: TurnRequest, config: AppConfig) {
  const { session, accountId, platformMessage: event, text } = request;
  if (session.source === "portal") {
    if (!event && session.user_id === "member" && accountId !== "default" && /^[A-Za-z0-9_-]{1,128}$/.test(accountId) &&
        session.chat_id !== "inbox" && !session.chat_id?.startsWith("legacy-inbox-")) return text;
    return;
  }
  if (accountId !== "default" || !event?.bot || event.rawText !== event.text || event.bot === session.user_id) return;
  if (session.source === "discord" && event.workspace === null && ids.discord.test(event.id) && event.text === text) return text;
  if (session.source === "slack") return slackText(request, config, event);
}

function currentCaller(ctx: Delegation, request: TurnRequest, call: ToolContext) {
  const { session, requesterId } = request;
  return call.restricted === true && call.sessionId === ctx.sessionId && ctx.sessionId === session.id && call.platform === session.source &&
    !!session.chat_id && call.chatId === session.chat_id && call.accountId === request.accountId && request.accountId === session.account_id &&
    !!requesterId && requesterId === session.user_id && request.freshHuman === true && !request.sender &&
    request.enabledToolsets == null && !request.signal.aborted && !call.signal?.aborted && !request.steering?.size;
}

function ownerAccount(config: AppConfig, platform: Platform) {
  const module = config.modules?.[platform];
  const owner = module?.settings?.my_account;
  if (module?.enabled && typeof owner === "string" && ids[platform].test(owner)) return owner;
}

async function listed(ctx: Delegation, config: AppConfig, platform: Platform, user: string, role: "sender" | "recipient") {
  const owner = ownerAccount(config, platform);
  if (!owner || !ids[platform].test(user) || user === "USLACKBOT") return false;
  const { access } = ctx.runtime;
  if (user === owner && (role !== "recipient" || platform !== "slack" ||
      !z.array(z.string()).parse(await access.get("slack-admins")).includes(user))) return false;
  if (platform === "slack") {
    if (z.array(z.string()).parse(await access.get("slack-blocked")).includes(user)) return false;
  }
  return z.array(z.string()).parse(await access.get(`${platform}-users`)).includes(user);
}

function matchesUpload(request: TurnRequest, message: number, content: string | null) {
  const { initialImage, attachments, slackEvent, text } = request;
  if (slackEvent && (slackEvent.fileCount ?? 0) !== attachments.length) return false;
  if (!initialImage) return !attachments.length && content === text;
  return attachments.length === 1 && initialImage.message === message && initialImage.text === text && initialImage.content === content;
}

async function currentHuman(ctx: Delegation, request: TurnRequest, config: AppConfig, message: number) {
  const { session, accountId } = request;
  const { store } = ctx.runtime;
  const { source, user_id: user } = session;
  if (source === "slack" && !ctx.checkWrite) return false;
  await (ctx.checkWrite ?? ctx.check)();
  if (source === "portal") {
    if (ctx.requester !== `portal:${accountId}`) return false;
  } else {
    if (!user || (source !== "slack" && source !== "discord") || !await listed(ctx, config, source, user, "sender")) return false;
    const binding = await new ChatBindings(store).resolve(source, user);
    if (ctx.requester !== `${binding ? `portal:${binding.accountId} via ` : ""}${source}:${user}`) return false;
  }
  const latest = await store.db.selectFrom("messages").select(["id", "content", "sender_type", "sender_id", "active", "display_kind"])
    .where("session_id", "=", session.id).where("role", "=", "user").orderBy("id", "desc").executeTakeFirst();
  return !!latest && Number(latest.id) === message && matchesUpload(request, message, latest.content) && latest.sender_type === "user" &&
    latest.sender_id === user && latest.active === 1 && !latest.display_kind;
}

function currentMessage(ctx: Delegation, request: TurnRequest, call: ToolContext) {
  const fresh = request.history.at(-1);
  if (currentCaller(ctx, request, call) && fresh?.session_id === request.session.id && fresh.role === "user" && fresh.sender_type === "user" &&
      fresh.sender_id === request.requesterId) return fresh;
}

async function destination(ctx: Delegation, request: TurnRequest, config: AppConfig, call: ToolContext, args: z.infer<typeof relayArgs>, lookup: Lookup) {
  const fresh = currentMessage(ctx, request, call);
  if (!fresh) return unavailable;
  const input = directText(request, config);
  const image = request.initialImage;
  if (!matchesUpload(request, fresh.id, fresh.content)) {
    return request.attachments.length || request.slackEvent?.fileCount ? clarifyImage : unavailable;
  }
  if (!input) return image ? clarifyImage : unavailable;
  if (!await currentHuman(ctx, request, config, fresh.id)) return unavailable;
  const target = await instruction(input, args, lookup, !!image);
  if (image && (target?.platform !== "slack" || !sharesImage(target.body))) return clarifyImage;
  if (!target) return args.recipient ? { error: "Not sent. Ask for the teammate's full Slack name or mention and message together." } : unavailable;
  if (!safeBody(target.body)) return unavailable;
  return { fresh, target, image };
}

// The durable outbox references the original row instead of copying a private transcript.
// The insert claims this human event once, even across concurrent turns or lost receipts.
async function relay(ctx: Delegation, request: TurnRequest, config: AppConfig, call: ToolContext, send: Send, args: z.infer<typeof relayArgs>, lookup: Lookup) {
  const { session, platformMessage: event } = request;
  const { store } = ctx.runtime;
  const result = await destination(ctx, request, config, call, args, lookup);
  if ("error" in result) return result;
  const { fresh, target, image } = result;
  const { platform, user, body } = target;
  const actor = `${session.source}:${session.source === "portal" ? session.account_id : session.user_id}`;
  const sender = personFor(config, session.source, session.source === "portal" ? session.account_id : session.user_id!);
  if (sender?.[`${platform}_id`] === user || actor === `${platform}:${user}` || (session.source === platform && event?.bot === user)) return unavailable;
  const from = await attribution(ctx, request, config);
  const text = target.verb === "ask" ? `From ${from}, asking ${body}` : `From ${from}:\n“${body}”`;
  const allowed = async () => await currentHuman(ctx, request, config, fresh.id) && await listed(ctx, config, platform, user, "recipient") &&
    !await new ChatBindings(store).containsCode(body) && ctx.runtime.vault().redact(text) === text && currentCaller(ctx, request, call);
  if (!await allowed()) return unavailable;
  const origin = event ? [actor, event.workspace, session.chat_id!.split(":")[0], event.id] : [actor, session.id, fresh.id];
  const key = `team-message:${hash(origin)}`;
  const digest = hash(image ? [platform, user, text, image.base64] : [platform, user, text]);
  const id = randomUUID();
  const intent = JSON.stringify({ session: session.id, message: fresh.id, platform, user, digest, id });
  const claim = await store.db.insertInto("kv").values({ key, value: intent })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claim) return await store.getKv(key) === `sent:${digest}` ? sent : unavailable;
  const ownerRelay = user === ownerAccount(config, platform);
  await send(platform, user, text, id, () => allowed().catch(() => false), ownerRelay, image && Buffer.from(image.base64, "base64"));
  await store.setKv(key, `sent:${digest}`);
  return sent;
}

export function teamMessageTools(ctx: Delegation, request: TurnRequest, config: AppConfig, send?: Send, lookup?: Lookup): RegisteredTool[] {
  if (!ctx.teamWorkspace || !config.slack?.default_profile || !send || request.session.chat_type !== "dm") return [];
  return [defineTool({
    name: "team_send_message",
    description: "Send one attributed DM to a listed teammate, including the owner on Slack. For ‘send Jules a message on Slack saying hello’ use recipient ‘Jules’ and body ‘hello’. For ‘ask Jules if the shipment arrived’ use recipient ‘Jules’ and body ‘if the shipment arrived’. Copy both from this private request. A single current image can accompany a Slack DM: for ‘tell Jules I want this with extra prints’ use body ‘I want this with extra prints’. Never supply paths, upload markers or words from the image. Ask if unclear. Use the full name or Slack mention when given. For exact ‘send slack:U123: Hello’ or ‘send discord:123: Hello’ commands omit both. No links, secrets, approvals or impersonation. Never retry uncertain delivery.",
    parameters: relayArgs,
    execute: (args, call) => relay(ctx, request, config, call, send, args, lookup).catch(() => unavailable),
  })];
}
