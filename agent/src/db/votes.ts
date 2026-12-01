/**
 * Thumbs up and down on Nako's replies, from any platform. Each sent Slack or Discord message is
 * remembered with the reply it carried, so a reaction on it links back to the saved transcript row.
 */
import { sql } from "kysely";
import { ReplyVoteRowSchema, type ReplyVoteRow } from "./schemas.ts";
import type { SessionStore } from "./sessions.ts";

export type Vote = 1 | -1;

/** Letters and digits only, so Slack's mrkdwn or Discord's escaping still matches the saved markdown. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export class VoteStore {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  /** Links sent platform messages to the newest reply saved in `sessionId`. */
  async rememberSent(platform: string, channel: string, messageIds: readonly string[], sessionId: string): Promise<void> {
    if (messageIds.length === 0) return;
    const db = this.#store.db;
    const reply = await db.selectFrom("messages").select("id").where("session_id", "=", sessionId).where("role", "=", "assistant")
      .orderBy("id", "desc").executeTakeFirst();
    for (const messageId of messageIds) {
      await db.insertInto("reply_messages")
        .values({ platform, channel, message_id: messageId, session_id: sessionId, row_id: reply ? Number(reply.id) : null })
        .onConflict((oc) => oc.columns(["platform", "channel", "message_id"]).doNothing())
        .execute();
    }
  }

  /**
   * The saved reply a platform message carried: the link saved when it was sent, or for a message
   * sent before links were kept, the reply in that channel's chats whose text matches.
   */
  async #reply(platform: string, channel: string, messageId: string, text: string | null) {
    const db = this.#store.db;
    const linked = await db.selectFrom("reply_messages").select(["session_id", "row_id"])
      .where("platform", "=", platform).where("channel", "=", channel).where("message_id", "=", messageId).executeTakeFirst();
    if (linked) return { sessionId: linked.session_id, rowId: linked.row_id === null ? null : Number(linked.row_id) };
    const wanted = plain(text ?? "").slice(0, 200);
    if (!wanted) return null;
    // A channel's chats: the channel itself, its threads, and guests' own chats in it.
    const rows = await db.selectFrom("messages").innerJoin("sessions", "sessions.id", "messages.session_id")
      .select(["messages.id", "messages.session_id", "messages.content"])
      .where("sessions.source", "=", platform).where("messages.role", "=", "assistant")
      .where((eb) => eb.or([eb("sessions.chat_id", "=", channel), eb("sessions.chat_id", "like", `${channel}:%`)]))
      .orderBy("messages.id", "desc").limit(500).execute();
    // A long reply goes out as several messages; any one of them is part of the saved reply.
    const hit = rows.find((row) => plain(row.content ?? "").includes(wanted));
    return hit ? { sessionId: hit.session_id, rowId: Number(hit.id) } : null;
  }

  /** Records one person's vote on one message, replacing their earlier vote there. */
  async cast(input: {
    platform: string; channel: string; messageId: string; voter: string; voterName: string | null; profile: string;
    vote: Vote; text?: string | null; reply?: { sessionId: string; rowId: number };
  }): Promise<void> {
    const reply = input.reply ?? await this.#reply(input.platform, input.channel, input.messageId, input.text ?? null);
    const row = {
      platform: input.platform, channel: input.channel, message_id: input.messageId, voter: input.voter, voter_name: input.voterName,
      profile: input.profile, vote: input.vote, session_id: reply?.sessionId ?? null, row_id: reply?.rowId ?? null,
      text: input.text ?? null, voted_at: Date.now() / 1000,
    };
    await this.#store.db.insertInto("reply_votes").values(row)
      .onConflict((oc) => oc.columns(["platform", "channel", "message_id", "voter"]).doUpdateSet({ vote: row.vote, voted_at: row.voted_at, voter_name: row.voter_name }))
      .execute();
  }

  /** Takes a vote back; only the vote it names, so removing 👎 leaves a later 👍 alone. */
  async retract(platform: string, channel: string, messageId: string, voter: string, vote?: Vote): Promise<void> {
    let q = this.#store.db.deleteFrom("reply_votes")
      .where("platform", "=", platform).where("channel", "=", channel).where("message_id", "=", messageId).where("voter", "=", voter);
    if (vote !== undefined) q = q.where("vote", "=", vote);
    await q.execute();
  }

  /** Votes newest first, each with the reply it was on, plus karma (good minus bad) across every vote. */
  async list(profile: string, options: { platform?: string | null; vote?: Vote | null; before?: number | null; limit?: number } = {}) {
    const db = this.#store.db;
    const limit = options.limit ?? 50;
    let q = db.selectFrom("reply_votes").selectAll().where("profile", "=", profile);
    if (options.platform) q = q.where("platform", "=", options.platform);
    if (options.vote) q = q.where("vote", "=", options.vote);
    if (options.before) q = q.where("voted_at", "<", options.before);
    const rows: ReplyVoteRow[] = (await q.orderBy("voted_at", "desc").limit(limit).execute()).map((r) => ReplyVoteRowSchema.parse(r));
    const rowIds = rows.flatMap((r) => (r.row_id === null ? [] : [r.row_id]));
    const replies = new Map((rowIds.length ? await db.selectFrom("messages").select(["id", "content"]).where("id", "in", rowIds).execute() : [])
      .map((m) => [Number(m.id), m.content ?? ""]));
    const sessionIds = [...new Set(rows.flatMap((r) => (r.session_id ? [r.session_id] : [])))];
    const sessions = new Map((sessionIds.length ? await db.selectFrom("sessions").select(["id", "title", "source"]).where("id", "in", sessionIds).execute() : [])
      .map((s) => [s.id, s]));
    const total = await db.selectFrom("reply_votes").select(sql<number>`COALESCE(SUM(vote), 0)`.as("karma")).where("profile", "=", profile).executeTakeFirst();
    return {
      karma: Number(total?.karma ?? 0),
      votes: rows.map((r) => ({
        platform: r.platform, vote: r.vote, voter: r.voter, voter_name: r.voter_name, at: r.voted_at,
        session: r.session_id, row_id: r.row_id, title: r.session_id ? sessions.get(r.session_id)?.title ?? null : null,
        portal: r.session_id ? sessions.get(r.session_id)?.source === "portal" : false,
        text: (r.row_id !== null ? replies.get(r.row_id) : undefined) ?? r.text ?? "",
      })),
      before: rows.length === limit ? rows.at(-1)!.voted_at : null,
    };
  }

  /** The owner's own votes in one portal chat, by transcript row. */
  async portalVotes(sessionId: string): Promise<Record<string, Vote>> {
    const rows = await this.#store.db.selectFrom("reply_votes").select(["message_id", "vote"])
      .where("platform", "=", "portal").where("channel", "=", sessionId).execute();
    return Object.fromEntries(rows.map((r) => [r.message_id, Number(r.vote) as Vote]));
  }
}

/** 👍 and 👎 under any of their names, with or without a skin tone; anything else isn't a vote. */
export function voteOf(emoji: string): Vote | null {
  const name = emoji.replace(/::skin-tone-\d$/, "").replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "");
  if (["+1", "thumbsup", "👍"].includes(name)) return 1;
  if (["-1", "thumbsdown", "👎"].includes(name)) return -1;
  return null;
}
