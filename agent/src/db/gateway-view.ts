/**
 * What the portal's Gateway log and Votes pages read: one stream of everything said to and by Nako
 * on Slack, Discord and in portal chats, one message with all that happened to it, and every
 * reaction on Nako's own posts. Slack and Discord come from the gateway log; portal chats from
 * their saved transcripts.
 */
import { sql } from "kysely";
import type { SessionStore } from "./sessions.ts";

const PAGE = 50;
/** Who a portal message is from in the stream's person filter. */
export const YOU = "you";
export const NAKO = "nako";

export type StreamFilters = {
  platform?: string | null; channel?: string | null; user?: string | null; kind?: string | null; text?: string | null;
  before?: number | null; limit?: number;
};

export type ReactionFilters = { platform?: string | null; emoji?: string | null; before?: number | null; limit?: number };

type ReactionRow = {
  emoji: string; platform: string; channel: string; message_id: string; user: string | null; user_name: string | null;
  at: number; text: string; session: string | null; title: string | null; portal: boolean;
};

export type StreamRow = {
  key: string; platform: string; channel: string; channel_name: string | null; message_id: string; user_id: string | null;
  user_name: string | null; nako: boolean; text: string; at: number; outcome: string | null; reactions: string[];
  edited: boolean; deleted: boolean; session: string | null; backfilled: boolean;
};

type EventRow = {
  id: number; at: number; kind: string; platform: string; channel: string; message_id: string | null; thread_id: string | null;
  user_id: string | null; user_name: string | null; text: string | null; detail: string | null; reason: string | null;
  target_id: string | null; session_id: string | null; backfilled: number;
};

/** The kv key holding a channel's display name, written by the transports as they see channels. */
export const channelNameKey = (profile: string, platform: string, channel: string) => `gateway-channel:${profile}:${platform}:${channel}`;

/** What happened to a message, from its decision rows, as one word for the stream. */
function outcomeOf(decisions: EventRow[]): string | null {
  const details = decisions.map((d) => d.detail ?? "");
  if (details.includes("replied")) return "Replied";
  const last = decisions.at(-1);
  if (!last) return null;
  if (last.detail === "ignored") return last.reason === "no access" ? "No access" : "Ignored";
  return ({ "judge skip": "Judge skip", "no reply": "No reply", "turn failed": "Failed", turn: "Turn", "joined turn": "Turn",
    "judge respond": "Turn", "judge undecided": "Turn", "judge failed": "Turn", "stopped turn": "Stopped" } as Record<string, string>)[last.detail ?? ""] ?? null;
}

/** Emojis on a message now: adds and removes replayed in order, one entry per emoji. */
function standing(reactions: EventRow[]): string[] {
  const on = new Map<string, number>();
  for (const r of reactions) {
    const key = `${r.user_id}\u0000${r.detail}`;
    if (r.kind === "reaction_added") on.set(key, r.id);
    else on.delete(key);
  }
  return [...new Set([...on.keys()].map((k) => k.split("\u0000")[1]!))];
}

/** Looks up a channel's display name on its platform. */
export type ChannelNamer = (channel: string) => Promise<string | null>;

/** Channels named per filter read, so a first visit after a long gap stays quick; the rest follow on later visits. */
const NAMES_PER_READ = 25;

export class GatewayView {
  readonly #store: SessionStore;
  readonly #namers = new Map<string, ChannelNamer>();

  /** Lets the Gateway log name a platform's channels; the running Slack and Discord connections register here. */
  nameChannels(platform: string, namer: ChannelNamer): void {
    this.#namers.set(platform, namer);
  }

  /** Names the channels with no saved name yet, a few at a time; a failed lookup is tried again next time. */
  async #learnNames(profile: string, channels: Array<{ platform: string; channel: string }>, known: Map<string, string>): Promise<void> {
    const missing = channels.filter((c) => this.#namers.has(c.platform) && !known.has(channelNameKey(profile, c.platform, c.channel)));
    for (const c of missing.slice(0, NAMES_PER_READ)) {
      try {
        const name = await this.#namers.get(c.platform)!(c.channel);
        if (!name) continue;
        const key = channelNameKey(profile, c.platform, c.channel);
        await this.#store.setKv(key, name);
        known.set(key, name);
      } catch (error) {
        console.error(`${c.platform}: couldn't look up the name of channel ${c.channel}`, error);
      }
    }
  }

  constructor(store: SessionStore) {
    this.#store = store;
  }

  get #db() {
    return this.#store.db;
  }

  async #channelNames(profile: string, pairs: Array<[string, string]>): Promise<Map<string, string>> {
    const keys = [...new Set(pairs.map(([p, c]) => channelNameKey(profile, p, c)))];
    if (keys.length === 0) return new Map();
    const rows = await this.#db.selectFrom("kv").select(["key", "value"]).where("key", "in", keys).execute();
    return new Map(rows.map((r) => [r.key, r.value]));
  }

  /** The newest name each person went by, for reactions and rows that carry only an id. */
  async #userNames(profile: string, ids: string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids)];
    if (wanted.length === 0) return new Map();
    const rows = await this.#db.selectFrom("platform_events").select(["user_id", "user_name"]).where("profile", "=", profile)
      .where("user_id", "in", wanted).where("user_name", "is not", null).orderBy("id", "desc").execute();
    const out = new Map<string, string>();
    for (const r of rows) if (r.user_id && r.user_name && !out.has(r.user_id)) out.set(r.user_id, r.user_name);
    return out;
  }

  async #logRows(profile: string, f: StreamFilters, limit: number): Promise<EventRow[]> {
    let q = this.#db.selectFrom("platform_events").selectAll().where("profile", "=", profile);
    if (f.platform) q = q.where("platform", "=", f.platform);
    if (f.channel) q = q.where("channel", "=", f.channel);
    if (f.user === NAKO) q = q.where("kind", "=", "sent");
    else if (f.user) q = q.where("user_id", "=", f.user).where("kind", "=", "message");
    else if (f.kind === "people") q = q.where("kind", "=", "message");
    else if (f.kind === "nako") q = q.where("kind", "=", "sent");
    else q = q.where("kind", "in", ["message", "sent"]);
    if (f.kind === "replied" || f.kind === "ignored") {
      const detail = f.kind === "replied" ? "replied" : "ignored";
      q = q.where("kind", "=", "message").where("message_id", "in", (eb) => eb.selectFrom("platform_events as d").select("d.target_id")
        .where("d.profile", "=", profile).where("d.kind", "=", "decision").where("d.detail", "=", detail));
    }
    if (f.text) q = q.where(sql<boolean>`lower(text) like ${`%${f.text.toLowerCase()}%`}`);
    if (f.before) q = q.where("at", "<", f.before);
    return (await q.orderBy("at", "desc").orderBy("id", "desc").limit(limit).execute()) as unknown as EventRow[];
  }

  async #portalRows(profile: string, f: StreamFilters, limit: number) {
    const wantPortal = (!f.platform || f.platform === "portal") && !f.kind?.match(/^(replied|ignored)$/) && (!f.user || f.user === YOU || f.user === NAKO);
    if (!wantPortal) return [];
    let q = this.#db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
      .select(["m.id", "m.session_id", "m.role", "m.content", "m.timestamp", "s.title"])
      .where("s.source", "=", "portal").where("s.profile_name", "=", profile).where("m.display_kind", "is", null);
    const people = f.user === YOU || f.kind === "people";
    const nako = f.user === NAKO || f.kind === "nako";
    if (people) q = q.where("m.role", "=", "user");
    else if (nako) q = q.where("m.role", "=", "assistant");
    else q = q.where("m.role", "in", ["user", "assistant"]);
    // A person's own words, and Nako's finished replies, not the tool rounds in between.
    q = q.where((eb) => eb.or([
      eb.and([eb("m.role", "=", "user"), eb.or([eb("m.sender_type", "is", null), eb("m.sender_type", "=", "user")])]),
      eb.and([eb("m.role", "=", "assistant"), eb("m.tool_calls", "is", null), eb("m.content", "<>", "")]),
    ]));
    if (f.channel) q = q.where("m.session_id", "=", f.channel);
    if (f.text) q = q.where(sql<boolean>`lower(m.content) like ${`%${f.text.toLowerCase()}%`}`);
    if (f.before) q = q.where("m.timestamp", "<", f.before);
    return q.orderBy("m.id", "desc").limit(limit).execute();
  }

  /** Everything said, newest first: people's messages and Nako's posts, each with what came of it. */
  async stream(profile: string, f: StreamFilters = {}): Promise<{ rows: StreamRow[]; before: number | null }> {
    const limit = f.limit ?? PAGE;
    const logRows = f.platform === "portal" ? [] : await this.#logRows(profile, f, limit);
    const portal = await this.#portalRows(profile, f, limit);
    const ids = logRows.map((r) => r.message_id!).filter(Boolean);
    const related = ids.length === 0 ? [] : (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", profile)
      .where((eb) => eb.or([eb("target_id", "in", ids), eb.and([eb("message_id", "in", ids), eb("kind", "in", ["edited", "deleted"])])]))
      .orderBy("id").execute()) as unknown as EventRow[];
    const names = await this.#channelNames(profile, logRows.map((r) => [r.platform, r.channel]));
    const rows: StreamRow[] = logRows.map((r) => {
      const about = related.filter((x) => x.platform === r.platform && x.channel === r.channel && (x.target_id === r.message_id || x.message_id === r.message_id));
      const edits = about.filter((x) => x.kind === "edited" && x.message_id === r.message_id);
      const nako = r.kind === "sent";
      return {
        key: `${r.platform}:${r.channel}:${r.message_id}`, platform: r.platform, channel: r.channel,
        channel_name: names.get(channelNameKey(profile, r.platform, r.channel)) ?? null, message_id: r.message_id!, user_id: r.user_id,
        user_name: nako ? "Nako" : r.user_name, nako, text: (!nako && edits.at(-1)?.text) || r.text || "", at: Number(r.at),
        outcome: nako ? null : outcomeOf(about.filter((x) => x.kind === "decision" && x.target_id === r.message_id && x.detail !== null)),
        reactions: standing(about.filter((x) => x.kind.startsWith("reaction_"))), edited: !nako && edits.length > 0,
        deleted: about.some((x) => x.kind === "deleted" && x.message_id === r.message_id), session: r.session_id, backfilled: Number(r.backfilled) === 1,
      };
    });
    const votes = portal.length === 0 ? [] : await this.#db.selectFrom("reply_votes").select(["message_id", "vote"]).where("platform", "=", "portal")
      .where("message_id", "in", portal.map((p) => String(p.id))).execute();
    for (const p of portal) {
      const vote = votes.find((v) => v.message_id === String(p.id));
      const nako = p.role === "assistant";
      rows.push({
        key: `portal:${p.session_id}:${p.id}`, platform: "portal", channel: p.session_id, channel_name: p.title ?? null, message_id: String(p.id),
        user_id: nako ? NAKO : YOU, user_name: nako ? "Nako" : "You", nako, text: p.content ?? "", at: Number(p.timestamp), outcome: null,
        reactions: vote ? [Number(vote.vote) > 0 ? "+1" : "-1"] : [], edited: false, deleted: false, session: p.session_id, backfilled: false,
      });
    }
    rows.sort((a, b) => b.at - a.at);
    const page = rows.slice(0, limit);
    return { rows: page, before: page.length === limit ? page.at(-1)!.at : null };
  }

  /** The channels and people the stream's pickers offer. */
  async filters(profile: string) {
    const channels = await this.#db.selectFrom("platform_events").select(["platform", "channel"]).where("profile", "=", profile)
      .where("kind", "in", ["message", "sent"]).groupBy(["platform", "channel"]).execute();
    const names = await this.#channelNames(profile, channels.map((c) => [c.platform, c.channel]));
    await this.#learnNames(profile, channels, names);
    const people = await this.#db.selectFrom("platform_events").select(["platform", "user_id", sql<string>`max(user_name)`.as("user_name")])
      .where("profile", "=", profile).where("kind", "=", "message").where("user_id", "is not", null).groupBy(["platform", "user_id"]).execute();
    return {
      channels: channels.map((c) => ({ platform: c.platform, channel: c.channel, name: names.get(channelNameKey(profile, c.platform, c.channel)) ?? null })),
      people: people.map((p) => ({ platform: p.platform, user: p.user_id!, name: p.user_name ?? null })),
    };
  }

  /** One message and everything that happened to it, oldest first. */
  async message(profile: string, platform: string, channel: string, messageId: string) {
    if (platform === "portal") return this.#portalMessage(profile, channel, messageId);
    const rows = (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", profile).where("platform", "=", platform)
      .where("channel", "=", channel).where((eb) => eb.or([eb("message_id", "=", messageId), eb("target_id", "=", messageId)]))
      .orderBy("at").orderBy("id").limit(500).execute()) as unknown as EventRow[];
    const self = rows.find((r) => (r.kind === "message" || r.kind === "sent") && r.message_id === messageId);
    if (!self) return null;
    const replyIds = rows.filter((r) => r.kind === "decision" && r.detail === "replied" && r.target_id === messageId && r.message_id).map((r) => r.message_id!);
    const replies = replyIds.length === 0 ? [] : (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", profile)
      .where("platform", "=", platform).where("channel", "=", channel).where("kind", "=", "sent").where("message_id", "in", replyIds).execute()) as unknown as EventRow[];
    // For Nako's own post, the message it answered.
    const answered = rows.find((r) => r.kind === "decision" && r.detail === "replied" && r.message_id === messageId)?.target_id ?? null;
    const source = answered ? await this.#db.selectFrom("platform_events").select(["text", "user_name"]).where("profile", "=", profile)
      .where("platform", "=", platform).where("channel", "=", channel).where("kind", "=", "message").where("message_id", "=", answered).executeTakeFirst() : null;
    const reactions = rows.filter((r) => r.kind.startsWith("reaction_") && r.target_id === messageId);
    const names = await this.#userNames(profile, [...reactions, ...rows].map((r) => r.user_id ?? "").filter(Boolean));
    const nameOf = (r: EventRow) => r.user_name ?? (r.user_id ? names.get(r.user_id) ?? null : null);
    const nako = self.kind === "sent";
    const events = [
      ...rows.filter((r) => r.kind === "decision" && r.target_id === messageId && r.detail !== "replied")
        .map((r) => ({ kind: "decision", at: Number(r.at), detail: r.detail, reason: r.reason })),
      ...replies.map((r) => ({ kind: "replied", at: Number(r.at), text: r.text })),
      // Nako's own edits are a reply streaming in, not a change of mind.
      ...(nako ? [] : rows.filter((r) => r.kind === "edited" && r.message_id === messageId).map((r) => ({ kind: "edited", at: Number(r.at), text: r.text }))),
      ...rows.filter((r) => r.kind === "deleted" && r.message_id === messageId).map((r) => ({ kind: "deleted", at: Number(r.at) })),
    ].toSorted((a, b) => a.at - b.at);
    const seen = new Map<string, { emoji: string; user: string | null; removed: boolean }>();
    for (const r of reactions) seen.set(`${r.user_id}\u0000${r.detail}`, { emoji: r.detail ?? "", user: nameOf(r) ?? r.user_id, removed: r.kind === "reaction_removed" });
    const names2 = await this.#channelNames(profile, [[platform, channel]]);
    return {
      platform, channel, channel_name: names2.get(channelNameKey(profile, platform, channel)) ?? null, message_id: messageId,
      user_name: nako ? "Nako" : nameOf(self), nako, text: self.text ?? "", at: Number(self.at), backfilled: Number(self.backfilled) === 1,
      session: self.session_id ?? replies.find((r) => r.session_id)?.session_id ?? null,
      in_reply_to: source ? { user_name: source.user_name, text: source.text } : null, events, reactions: [...seen.values()],
    };
  }

  async #portalMessage(profile: string, session: string, id: string) {
    const row = await this.#db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
      .select(["m.id", "m.role", "m.content", "m.timestamp", "s.title"]).where("s.source", "=", "portal").where("s.profile_name", "=", profile)
      .where("m.session_id", "=", session).where("m.id", "=", Number(id)).executeTakeFirst();
    if (!row) return null;
    const vote = await this.#db.selectFrom("reply_votes").select("vote").where("platform", "=", "portal").where("channel", "=", session)
      .where("message_id", "=", id).executeTakeFirst();
    const nako = row.role === "assistant";
    return {
      platform: "portal", channel: session, channel_name: row.title ?? null, message_id: id, user_name: nako ? "Nako" : "You", nako,
      text: row.content ?? "", at: Number(row.timestamp), backfilled: false, session, in_reply_to: null, events: [],
      reactions: vote ? [{ emoji: Number(vote.vote) > 0 ? "+1" : "-1", user: "You", removed: false }] : [],
    };
  }

  /** Reactions standing on Nako's posts, newest first, any emoji; portal thumbs count as +1 and -1. */
  async reactions(profile: string, f: ReactionFilters = {}) {
    const limit = f.limit ?? PAGE;
    const rows = [
      ...(f.platform === "portal" ? [] : await this.#gatewayReactions(profile, f, limit)),
      ...(f.platform && f.platform !== "portal" ? [] : await this.#portalThumbs(profile, f, limit)),
    ].toSorted((a, b) => b.at - a.at);
    const page = rows.slice(0, limit);
    return { rows: page, before: page.length === limit ? page.at(-1)!.at : null };
  }

  async #gatewayReactions(profile: string, f: ReactionFilters, limit: number): Promise<ReactionRow[]> {
    let q = this.#db.selectFrom("platform_events as r")
      .innerJoin("platform_events as s", (j) => j.onRef("s.platform", "=", "r.platform").onRef("s.channel", "=", "r.channel")
        .onRef("s.message_id", "=", "r.target_id").onRef("s.profile", "=", "r.profile"))
      .leftJoin("sessions as c", "c.id", "s.session_id")
      .select(["r.id", "r.at", "r.platform", "r.channel", "r.target_id", "r.user_id", "r.user_name", "r.detail", "s.text", "s.session_id", "c.title"])
      .where("r.profile", "=", profile).where("r.kind", "=", "reaction_added").where("s.kind", "=", "sent")
      // Only reactions still on: no later removal of the same emoji by the same person.
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom("platform_events as x").select("x.id")
        .whereRef("x.platform", "=", "r.platform").whereRef("x.channel", "=", "r.channel").whereRef("x.target_id", "=", "r.target_id")
        .whereRef("x.user_id", "=", "r.user_id").whereRef("x.detail", "=", "r.detail").whereRef("x.id", ">", "r.id").where("x.kind", "=", "reaction_removed"))));
    if (f.platform) q = q.where("r.platform", "=", f.platform);
    if (f.emoji) q = q.where("r.detail", "=", f.emoji);
    if (f.before) q = q.where("r.at", "<", f.before);
    const found = await q.orderBy("r.at", "desc").orderBy("r.id", "desc").limit(limit).execute();
    const names = await this.#userNames(profile, found.map((r) => r.user_id ?? "").filter(Boolean));
    return found.map((r) => ({
      emoji: r.detail ?? "", platform: r.platform, channel: r.channel, message_id: r.target_id ?? "", user: r.user_id,
      user_name: r.user_name ?? (r.user_id ? names.get(r.user_id) ?? null : null), at: Number(r.at), text: r.text ?? "",
      session: r.session_id, title: r.title ?? null, portal: false,
    }));
  }

  async #portalThumbs(profile: string, f: ReactionFilters, limit: number): Promise<ReactionRow[]> {
    const vote = f.emoji === "+1" ? 1 : f.emoji === "-1" ? -1 : null;
    if (f.emoji && vote === null) return [];
    let q = this.#db.selectFrom("reply_votes as v").leftJoin("messages as m", (j) => j.on(sql<boolean>`m.id = CAST(v.message_id AS INTEGER)`))
      .leftJoin("sessions as c", "c.id", "v.channel")
      .select(["v.vote", "v.voted_at", "v.channel", "v.message_id", "v.text", "m.content", "c.title"])
      .where("v.platform", "=", "portal").where("v.profile", "=", profile);
    if (vote !== null) q = q.where("v.vote", "=", vote);
    if (f.before) q = q.where("v.voted_at", "<", f.before);
    return (await q.orderBy("v.voted_at", "desc").limit(limit).execute()).map((v) => ({
      emoji: Number(v.vote) > 0 ? "+1" : "-1", platform: "portal", channel: v.channel, message_id: v.message_id, user: YOU,
      user_name: "You", at: Number(v.voted_at), text: v.content ?? v.text ?? "", session: v.channel, title: v.title ?? null, portal: true,
    }));
  }

  /** Every emoji left on Nako's posts, most used first, for the Votes filter. */
  async emojis(profile: string): Promise<string[]> {
    const used = await this.#db.selectFrom("platform_events as r")
      .innerJoin("platform_events as s", (j) => j.onRef("s.platform", "=", "r.platform").onRef("s.channel", "=", "r.channel")
        .onRef("s.message_id", "=", "r.target_id").onRef("s.profile", "=", "r.profile"))
      .select(["r.detail", sql<number>`count(*)`.as("n")]).where("r.profile", "=", profile).where("r.kind", "=", "reaction_added")
      .where("s.kind", "=", "sent").where("r.detail", "is not", null).groupBy("r.detail").orderBy("n", "desc").execute();
    const list = used.map((u) => u.detail!);
    for (const thumb of ["+1", "-1"]) if (!list.includes(thumb)) list.push(thumb);
    return list;
  }
}
