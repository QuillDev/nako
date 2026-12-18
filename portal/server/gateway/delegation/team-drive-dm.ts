import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import type { ModulePolicy } from "../policy.ts";
import type { TurnRequest } from "../runtime.ts";
import type { Delegation } from "./types.ts";

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const pending = z.object({
  session: z.string(), message: z.int(), digest: z.string(), length: z.int().positive(), expires: z.number(),
  url: z.string(), version: z.string(), name: z.string(), query: z.string().optional(),
});

async function latest(ctx: Delegation, session: string) {
  return ctx.runtime.store.db.selectFrom("messages").select(["id", "active", "content", "sender_type", "sender_id", "display_kind"])
    .where("session_id", "=", session).where("role", "=", "user").orderBy("id", "desc").executeTakeFirst();
}

export async function checkHuman(ctx: Delegation, request: TurnRequest) {
  if (request.session.source === "slack" && !ctx.checkWrite) throw Error();
  await (ctx.checkWrite ?? ctx.check)();
  const row = await latest(ctx, ctx.sessionId);
  if (!row || Number(row.id) !== request.history.at(-1)?.id || !row.active || row.display_kind || row.content !== request.text ||
      row.sender_type !== "user" || row.sender_id !== request.requesterId || request.sender || request.steering?.size) throw Error();
}

function replyKey(ctx: Delegation, request: TurnRequest, channel: string, id: string) {
  return `team-drive-reply:${hash([ctx.requester, request.session.source, request.platformMessage?.bot, channel, id])}`;
}

// A follow-up can repeat the previous literal search without putting a hidden file
// into channel history. A different match or another speaker cannot reuse it.
function privateReference(ctx: Delegation, message: number, query: string, file: string) {
  return hash([ctx.requester, ctx.sessionId, message, query.toLowerCase(), file]);
}

export async function priorDM(ctx: Delegation, request: TurnRequest, query: string, file: string) {
  const previous = request.history.slice(0, -1).findLast(row => row.role === "user");
  if (!previous?.active || previous.sender_type !== "user" || previous.sender_id !== request.requesterId || previous.session_id !== ctx.sessionId) return false;
  const saved = await ctx.runtime.store.getKv(`team-drive-private:${ctx.sessionId}`);
  return saved === privateReference(ctx, previous.id, query, file);
}

// Store a reference to the request, never copy a channel transcript to the outbox.
export async function requesterDM(ctx: Delegation, request: TurnRequest, config: AppConfig, send: NonNullable<ModulePolicy["sendTeamDM"]>,
  file: { id: string; name: string; url: string; version: string }, verifyFile: () => Promise<void>, forEdit: boolean, query?: string) {
  const { source, user_id: user, chat_id: chat } = request.session;
  const event = request.platformMessage;
  if ((source !== "slack" && source !== "discord") || !chat || !user || !event?.bot || event.bot === user) return;
  const { store } = ctx.runtime;
  const { name, url, version } = file;
  const offer = forEdit && event.text && request.text.endsWith(event.text) && !request.attachments.length;
  const label = name.replace(/[^\p{L}\p{M}\p{N} ()'-]/gu, " ").trim();
  const action = source === "slack" ? "Reply in thread" : "Use Reply on this message";
  const next = offer ? `Edit this file as requested? ${action} with yes within 15 minutes.` : "Ask here by filename if you need help reading it.";
  const text = `Work Drive result: ${label}\n${url}\n${next}`;
  const verify = async () => {
    await verifyFile();
    await checkHuman(ctx, request);
    return ctx.runtime.vault().redact(text) === text;
  };
  const origin = [source, user, event.workspace, chat.split(":")[0], event.id];
  const key = `team-drive:${hash(origin)}`;
  const id = randomUUID();
  const session = ctx.sessionId, message = request.history.at(-1)!.id;
  const intent = { id, origin, session, message, file: file.id, version };
  if (!await verify()) return;
  const claim = await store.db.insertInto("kv").values({ key, value: JSON.stringify(intent) })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claim) return;
  const receipt = await send(source, user, text, id, () => verify().catch(() => false));
  if (offer && receipt) {
    await store.setKv(replyKey(ctx, request, receipt.channel, receipt.id), JSON.stringify({
      session, message, digest: hash([config.slack, request.text]), length: event.text.length, expires: Date.now() + 900_000,
      url, version, name, query,
    }));
  }
  if (query) await store.setKv(`team-drive-private:${session}`, privateReference(ctx, message, query, file.id));
  await store.setKv(key, "sent");
}

// Only the first reply on the exact DM receipt can resume the request. Neither the model
// nor a quoted message supplies a session, target, requester, or original instruction.
export async function takeDriveReply(ctx: Delegation, request: TurnRequest, config: AppConfig, direct: boolean) {
  const { source, chat_id, chat_type } = request.session;
  const event = request.platformMessage;
  const reply = source === "slack" ? request.replyThread : event?.replyTo;
  if (!direct || chat_type !== "dm" || !chat_id || !reply || !event?.bot || !event.rawText) return;
  const { store } = ctx.runtime;
  const key = replyKey(ctx, request, chat_id.split(":")[0], reply);
  const saved = await store.db.deleteFrom("kv").where("key", "=", key).returning("value").executeTakeFirst();
  if (!saved || !/^yes[.!]?$/i.test(event.rawText.trim()) || request.attachments.length) return;
  const target = pending.parse(JSON.parse(saved.value));
  const session = await store.getSession(target.session);
  if (!session?.chat_id || session.user_id !== request.requesterId || session.source !== source || session.hidden || session.ended_at !== null) return;
  async function original() {
    await checkHuman(ctx, request);
    const row = await latest(ctx, target.session);
    if (!row?.content || !row.active || row.display_kind || row.sender_type !== "user" || row.sender_id !== request.requesterId ||
        Number(row.id) !== target.message || hash([config.slack, row.content]) !== target.digest || Date.now() >= target.expires) throw Error();
    return row.content.slice(-target.length);
  }
  return { target, original, channel: source === "slack" ? session.chat_id.split(":")[0] : undefined };
}
export type DriveReply = Awaited<ReturnType<typeof takeDriveReply>>;
