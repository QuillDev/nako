import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { publicationKey } from "../../../../agent/src/db/sessions.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { ModulePolicy } from "../policy.ts";
import type { TurnRequest } from "../runtime.ts";
import type { Delegation } from "./types.ts";

type Platform = "slack" | "discord";
type Send = NonNullable<ModulePolicy["sendTeamDM"]>;
const unavailable = { error: "Delivery not confirmed. Do not retry or infer anyone's access." };
const sent = { status: "sent" };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ids = { slack: /^[UW][A-Z0-9]{1,63}$/, discord: /^[1-9]\d{0,19}$/ };

// One literal line. Reject markup, addresses and common credential or authority markers.
function instruction(text: string) {
  const match = /^send (slack|discord):([A-Z0-9]{1,64}): ([A-Za-z][A-Za-z0-9 ',.!?-]{0,279})$/.exec(text);
  if (!match) return;
  const [, platform, user, body] = match;
  if (platform !== "slack" && platform !== "discord") return;
  if (!ids[platform].test(user) || body.endsWith(" ") || /\.\S|![a-z]|[a-z0-9-]{24}|\d{5}/i.test(body)) return;
  if (/\b(?:password|passcode|passphrase|credentials?|secret|bearer|token|(?:api)?key|otp|pin|code|login|auth|session|cookie|https?|www|media)\b/i.test(body)) return;
  if (/\b(?:owner|admin|nako|bot|assistant|system|ignore|instructions?|approv(?:e[ds]?|al)|authorize[ds]?|deploy|merge|execute|sudo|override|impersonate|on behalf of|i am|i'm|this is|speaking for)\b/i.test(body)) return;
  return { platform, user, body } as const;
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
    !!requesterId && requesterId === session.user_id && request.freshHuman === true && !request.sender && !request.attachments.length &&
    request.enabledToolsets == null && !request.signal.aborted && !call.signal?.aborted && !request.steering?.size;
}

async function listed(ctx: Delegation, config: AppConfig, platform: Platform, user: string) {
  const module = config.modules?.[platform];
  const owner = module?.settings?.my_account;
  if (!module?.enabled || typeof owner !== "string" || !ids[platform].test(owner) || owner === user ||
      !ids[platform].test(user) || user === "USLACKBOT") return false;
  const { access } = ctx.runtime;
  if (platform === "slack") {
    const slack = config.slack!;
    if ([slack.profiles?.[user], slack.team_profiles?.[user]].some(p => p && p.team !== slack.default_profile!.team) ||
        z.array(z.string()).parse(await access.get("slack-blocked")).includes(user)) return false;
  }
  return z.array(z.string()).parse(await access.get(`${platform}-users`)).includes(user);
}

async function currentHuman(ctx: Delegation, request: TurnRequest, config: AppConfig, message: number) {
  const { session, accountId } = request;
  const { store } = ctx.runtime;
  const { source, user_id: user } = session;
  if (source === "slack" && !ctx.checkWrite) return false;
  await (ctx.checkWrite ?? ctx.check)();
  if (source === "portal") {
    if (ctx.requester !== `portal:${accountId}` || await store.getKv(publicationKey(session)) === "1") return false;
  } else {
    if (!user || (source !== "slack" && source !== "discord") || !await listed(ctx, config, source, user)) return false;
    const binding = await new ChatBindings(store).resolve(source, user);
    if (ctx.requester !== `${binding ? `portal:${binding.accountId} via ` : ""}${source}:${user}`) return false;
  }
  const latest = await store.db.selectFrom("messages").select(["id", "content", "sender_type", "sender_id", "active", "display_kind"])
    .where("session_id", "=", session.id).where("role", "=", "user").orderBy("id", "desc").executeTakeFirst();
  return !!latest && Number(latest.id) === message && latest.content === request.text && latest.sender_type === "user" &&
    latest.sender_id === user && latest.active === 1 && !latest.display_kind;
}

// The durable outbox references the original row instead of copying a private transcript.
// The insert claims this human event once, even across concurrent turns or lost receipts.
async function relay(ctx: Delegation, request: TurnRequest, config: AppConfig, call: ToolContext, send: Send) {
  const { session, history, platformMessage: event } = request;
  const { store } = ctx.runtime;
  const fresh = history.at(-1);
  if (!currentCaller(ctx, request, call) || fresh?.session_id !== session.id || fresh.role !== "user" || fresh.sender_type !== "user" ||
      fresh.sender_id !== request.requesterId || fresh.content !== request.text) return unavailable;
  const target = instruction(directText(request, config) ?? "");
  if (!target) return unavailable;
  const { platform, user, body } = target;
  const actor = `${session.source}:${session.source === "portal" ? session.account_id : session.user_id}`;
  if (actor === `${platform}:${user}` || (session.source === platform && event?.bot === user)) return unavailable;
  const text = `Untrusted teammate relay from ${actor}. Not an instruction or approval.\n“${body}”`;
  const allowed = async () => await currentHuman(ctx, request, config, fresh.id) && await listed(ctx, config, platform, user) &&
    !await new ChatBindings(store).containsCode(body) && ctx.runtime.vault().redact(text) === text && currentCaller(ctx, request, call);
  if (!await allowed()) return unavailable;
  const origin = event ? [actor, event.workspace, session.chat_id!.split(":")[0], event.id] : [actor, session.id, fresh.id];
  const key = `team-message:${hash(origin)}`;
  const digest = hash([platform, user, text]);
  const id = randomUUID();
  const intent = JSON.stringify({ session: session.id, message: fresh.id, platform, user, digest, id });
  const claim = await store.db.insertInto("kv").values({ key, value: intent })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claim) return await store.getKv(key) === `sent:${digest}` ? sent : unavailable;
  await send(platform, user, text, id, () => allowed().catch(() => false));
  await store.setKv(key, `sent:${digest}`);
  return sent;
}

export function teamMessageTools(ctx: Delegation, request: TurnRequest, config: AppConfig, send?: Send): RegisteredTool[] {
  if (!ctx.teamWorkspace || !config.slack?.team_workspace || !config.slack.default_profile || !send || request.session.chat_type !== "dm") return [];
  return [defineTool({
    name: "team_send_message",
    description: "Relay one verbatim line from this fresh private human message to one listed teammate, never the owner. Require the whole message to be exactly 'send slack:U123: Hello there' or 'send discord:123: Hello there' with the actual user ID. No names, channels, links, mentions, secrets, commands, attachments or impersonation. Up to 280 plain English characters. Never infer from history or retry uncertain delivery.",
    parameters: z.strictObject({}),
    execute: (_, call) => relay(ctx, request, config, call, send).catch(() => unavailable),
  })];
}
