/**
 * Slack over Socket Mode (receive) and the Web API (send). A DM is one chat; in a
 * channel each thread is its own chat, and replies go into that thread.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { chunkText, extractMediaLines, type InboundMessage, type LogEvent, type ModuleContext, saysName, SLACK_NO_REPLY, slackNames, type SlackVerdict, TURN_FAILED_NOTE, type TurnSink, voteOf } from "../api.ts";

const API = "https://slack.com/api";
const FILES_ORIGIN = "https://files.slack.com";
// Slack rejects a JSON body on these with invalid_arguments; they only read form fields.
const FORM_METHODS = new Set(["files.getUploadURLExternal", "files.info"]);
export const SLACK_LIMIT = 3900;
/** How many earlier messages the judge reads before deciding. */
const JUDGE_CONTEXT_MESSAGES = 20;
/** A second copy of a message already handled; logged once, not twice. */
const DUPLICATE = "duplicate";
/** The runtime and agent commands; other text starting with "/" is an ordinary message. */
const SLACK_COMMANDS = new Set(["/stop", "/compact", "/status", "/model"]);
/** Slack eats a leading "/" as its own slash command, so "!model" stands in for "/model". */
const SLACK_ALIASES = new Map([["!model", "/model"]]);
const NO_ACCESS_NOTE = "hi, you don't have access to me yet. ask {owner} to add you.";
/** Someone without access hears the note at most once in this long. */
const NO_ACCESS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** The text with a leading alias swapped for the command it stands for, arguments kept. */
function unalias(text: string): string {
  const alias = SLACK_ALIASES.get(text.split(/\s+/)[0]!);
  return alias ? `${alias}${text.slice(text.search(/\s|$/))}` : text;
}

const EnvelopeSchema = z.looseObject({
  type: z.string(),
  envelope_id: z.string().optional(),
  payload: z.unknown().optional(),
});

const MessageEventSchema = z.looseObject({
  type: z.string(),
  channel: z.string(),
  user: z.string().optional(),
  text: z.string().default(""),
  ts: z.string(),
  thread_ts: z.string().optional(),
  parent_user_id: z.string().optional(),
  channel_type: z.string().optional(),
  bot_id: z.string().optional(),
  username: z.string().optional(),
  subtype: z.string().optional(),
  files: z
    .array(z.looseObject({ name: z.string().optional(), mimetype: z.string().optional(), url_private_download: z.string().optional() }))
    .default([]),
});

type SlackMessage = z.infer<typeof MessageEventSchema>;

/** Someone's edit or delete of a message, which Slack sends as a message event with a subtype. */
const ChangeEventSchema = z.looseObject({
  type: z.literal("message"),
  subtype: z.enum(["message_changed", "message_deleted"]),
  channel: z.string(),
  deleted_ts: z.string().optional(),
  message: z.looseObject({ ts: z.string(), text: z.string().default(""), user: z.string().optional(), bot_id: z.string().optional(), thread_ts: z.string().optional() }).optional(),
  previous_message: z.looseObject({ ts: z.string(), user: z.string().optional(), bot_id: z.string().optional() }).optional(),
});

const ReactionEventSchema = z.looseObject({
  type: z.enum(["reaction_added", "reaction_removed"]),
  user: z.string(),
  reaction: z.string(),
  item_user: z.string().optional(),
  item: z.looseObject({ type: z.string(), channel: z.string(), ts: z.string() }),
});

export type SlackOptions = {
  myAccount?: string;
  botToken: string;
  appToken: string;
  /** In channels, hear only messages that tag or name the bot, or are inside a thread the bot is already in. */
  requireMention?: boolean;
  homeChannel?: string | null;
  homeThread?: string | null;
  /** Channels where every message reaches the agent and top-level chatter shares one chat per channel. */
  freeResponseChannels?: string[];
  /** Accept messages from other bots that have access; the bot's own messages are always dropped. */
  allowBots?: boolean;
  /** What someone without access hears when they DM or tag the bot; `{owner}` becomes the first admin's tag. */
  noAccessNote?: string;
  /** Also tell the home channel who asked without access. */
  notifyAccessRequests?: boolean;
  fetch?: typeof fetch;
  apiUrl?: string;
  /** Settings read again on every message, so config edits apply without a restart; they win over the ones above. */
  live?: () => Partial<SlackOptions> | Promise<Partial<SlackOptions>>;
};

/**
 * Slack only pings a raw `<@U…>`. Models also write "@Name (U…)", a bare "@U…", or keep the
 * "(Name)" our inbound lines put after a tag; turn all of those into the bare tag.
 */
export function slackMentions(text: string, names: ReadonlyMap<string, string>): string {
  return text
    .replace(/@?[\w.-]+ \((?:<@)?([UW][A-Z0-9]{8,})>?\)/g, "<@$1>")
    .replace(/(?<!<)@([UW][A-Z0-9]{8,})\b/g, "<@$1>")
    .replace(/<@([UW][A-Z0-9]{8,})> \(@?([^()\n]+)\)/g, (tag, id: string, name: string) =>
      names.get(id)?.toLowerCase() === name.trim().toLowerCase() ? `<@${id}>` : tag);
}

/**
 * Slack mrkdwn isn't markdown: links are `<url|label>`, bold is `*x*`, italic `_x_`, strike `~x~`,
 * and it has no headers. Convert those, leaving code and existing `<...>` Slack tokens untouched.
 */
export function slackMrkdwn(text: string): string {
  const kept: string[] = [];
  const keep = (value: string) => `\u0000${kept.push(value) - 1}\u0000`;
  const passes: Array<[RegExp, (m: string, ...groups: string[]) => string]> = [
    [/```(?:[^\n]*\n)?[\s\S]*?```/g, (m) => keep(m.replace(/^```[^\s`]+[ \t]*(\r?\n)/, "```$1"))],
    [/`[^`\n]+`/g, (m) => keep(m)],
    [/(?<!!)\[([^\]]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_m, label, url) => keep(`<${url.replace(/^<(.*)>$/, "$1")}|${label}>`)],
    [/<(?:[@#!]|(?:https?|mailto|tel):)[^>\n]+>/g, (m) => keep(m)],
    [/^#{1,6}\s+(.+)$/gm, (_m, inner) => keep(`*${inner.trim().replace(/\*\*(.+?)\*\*/g, "$1")}*`)],
    [/\*\*\*(.+?)\*\*\*/g, (_m, inner) => keep(`*_${inner}_*`)],
    // Slack misses a closing `*` right after punctuation; a zero-width space before it fixes that.
    [/\*\*(.+?)\*\*/g, (_m, inner) => keep(`*${inner}${/[\w]$/.test(inner) ? "" : "\u200b"}*`)],
    [/(?<!\*)\*(\S(?:[^*\n]*?\S)?)\*(?!\*)/g, (_m, inner) => keep(`_${inner}_`)],
    [/~~(.+?)~~/g, (_m, inner) => keep(`~${inner}~`)],
  ];
  for (const [pattern, convert] of passes) text = text.replace(pattern, convert);
  for (let i = kept.length - 1; i >= 0; i -= 1) text = text.replace(`\u0000${i}\u0000`, () => kept[i]!);
  return text;
}

type SlackPost = { text: string; blocks?: Array<Record<string, unknown>> };
type MarkdownTable = { raw: string; align: Array<"left" | "center" | "right" | null>; rows: string[][] };
const TABLE_DELIMITER = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const NUMBER_CELL = /^[(+-]?[$€£¥]?[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?%?\)?$/;

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|").replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"));
}

/** Splits markdown into prose and GFM tables, skipping anything inside code fences. */
function markdownSegments(text: string): Array<string | MarkdownTable> {
  const lines = text.split("\n");
  const segments: Array<string | MarkdownTable> = [];
  let prose: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (fenced || !line.includes("|") || !TABLE_DELIMITER.test(lines[i + 1]?.trim() ?? "")) {
      prose.push(line);
      continue;
    }
    const header = tableCells(line);
    const align = tableCells(lines[i + 1]!).map((d) => d.endsWith(":") ? d.startsWith(":") ? "center" : "right" : d.startsWith(":") ? "left" : null);
    if (align.length !== header.length) {
      prose.push(line);
      continue;
    }
    let end = i + 2;
    while (end < lines.length && lines[end]!.includes("|") && lines[end]!.trim()) end += 1;
    const rows = [header, ...lines.slice(i + 2, end).map((row) => header.map((_, c) => tableCells(row)[c] ?? ""))];
    if (prose.length) segments.push(prose.join("\n"));
    prose = [];
    segments.push({ raw: lines.slice(i, end).join("\n"), align, rows });
    i = end - 1;
  }
  if (prose.length) segments.push(prose.join("\n"));
  return segments;
}

/** A Block Kit table; columns whose body cells are all numbers align right unless the markdown says otherwise. */
function tableBlock({ align, rows }: MarkdownTable): Record<string, unknown> {
  const numeric = (c: number) => rows.slice(1).some((row) => row[c]) && rows.slice(1).every((row) => !row[c] || NUMBER_CELL.test(row[c]!));
  return {
    type: "table",
    column_settings: align.map((a, c) => ({ align: a ?? (numeric(c) ? "right" : "left") })),
    // Slack rejects an empty raw_text cell; an empty rich_text one is fine.
    rows: rows.map((row) => row.map((text) => text ? { type: "raw_text", text } : { type: "rich_text", elements: [{ type: "rich_text_section", elements: [] }] })),
  };
}

/** The ts of the message a file (from `files.info`) was shared as in `channel`, once Slack has shared it. */
function sharedTs(info: Record<string, unknown>, channel: string): string[] {
  const shares = z.looseObject({ shares: z.record(z.string(), z.record(z.string(), z.array(z.looseObject({ ts: z.string() })))).optional() }).catch({}).parse(info.file).shares;
  const ts = shares?.public?.[channel]?.[0]?.ts ?? shares?.private?.[channel]?.[0]?.ts;
  return ts ? [ts] : [];
}

/**
 * The messages that post `text`: plain mrkdwn chunks, or, when it holds markdown tables, Block Kit
 * messages with the prose in sections and each table as a table block, in order. A table past
 * Slack's limits (100 rows, 20 columns, 10,000 characters of cells per message) posts as a code block.
 */
export function slackPosts(text: string): SlackPost[] {
  const segments = markdownSegments(text);
  if (!segments.some((s) => typeof s !== "string")) return chunkText(slackMrkdwn(text), SLACK_LIMIT).map((chunk) => ({ text: chunk }));
  const posts: SlackPost[] = [];
  let blocks: Array<Record<string, unknown>> = [];
  let fallback: string[] = [];
  let cellChars = 0;
  const flush = () => {
    if (blocks.length) posts.push({ text: fallback.join("\n").slice(0, SLACK_LIMIT), blocks });
    blocks = [];
    fallback = [];
    cellChars = 0;
  };
  const addProse = (prose: string) => {
    const mrkdwn = slackMrkdwn(prose).trim();
    if (!mrkdwn) return;
    for (const chunk of chunkText(mrkdwn, 3000)) {
      if (blocks.length >= 50) flush();
      blocks.push({ type: "section", text: { type: "mrkdwn", text: chunk } });
      fallback.push(chunk);
    }
  };
  for (const segment of segments) {
    if (typeof segment === "string") {
      addProse(segment);
      continue;
    }
    const chars = segment.rows.flat().reduce((sum, cell) => sum + cell.length, 0);
    if (segment.rows.length > 100 || segment.align.length > 20 || chars > 10_000) {
      addProse(`\`\`\`\n${segment.raw}\n\`\`\``);
      continue;
    }
    if (cellChars + chars > 10_000 || blocks.length >= 50) flush();
    blocks.push(tableBlock(segment));
    fallback.push(segment.raw);
    cellChars += chars;
  }
  flush();
  return posts;
}

/** The chat a Slack message belongs to: the DM itself, or the channel thread it sits in. */
export function slackChatId(event: Pick<SlackMessage, "channel" | "channel_type" | "ts" | "thread_ts">): string {
  if (event.channel_type === "im") return event.channel;
  return `${event.channel}:${event.thread_ts ?? event.ts}`;
}

/** What the connection uses of its module's context; `bot` names the bot's own account. */
export type SlackHost = Pick<ModuleContext, "profile" | "access" | "log" | "votes" | "chats" | "kv" | "judgeSlack"> & { bot(id: string): void };

/** The message as the core takes it: the module adds the profile. */
type Inbound = Omit<InboundMessage, "profile">;

export async function resolveSlackAccount(connection: Pick<SlackOptions, "apiUrl" | "fetch">, token: string | undefined, id: string) {
  if (!token) throw new Error("Set the Slack bot token first");
  const res = await (connection.fetch ?? fetch)(`${connection.apiUrl ?? API}/users.info`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: new URLSearchParams({ user: id }),
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  const result = res.ok && z.object({ ok: z.literal(true), user: z.object({
    id: z.literal(id), name: z.string().min(1), real_name: z.string().optional(), is_bot: z.boolean().optional(), deleted: z.boolean().optional(),
    profile: z.object({ display_name: z.string().optional() }).optional(),
  }) }).safeParse(await res.json());
  if (!result || !result.success || result.data.user.is_bot || result.data.user.deleted) throw new Error("Couldn't find an active Slack user with this ID");
  const { name, profile, real_name } = result.data.user;
  return [profile?.display_name || real_name, `@${name}`].filter(Boolean).join(" ");
}

export class SlackTransport {
  readonly #host: SlackHost;
  readonly #options: SlackOptions;
  readonly #fetch: typeof fetch;
  readonly #api: string;
  #ws: WebSocket | null = null;
  #running = false;
  #attempt = 0;
  #botUserId: string | null = null;
  #botId: string | null = null;
  readonly #seen = new Set<string>();
  readonly #names = new Map<string, string>();
  /** The turn running in each chat, so a message queued into it keeps its reaction until that turn ends. */
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(host: SlackHost, options: SlackOptions) {
    this.#host = host;
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#api = options.apiUrl ?? API;
  }

  async #settings(): Promise<SlackOptions> {
    return { ...this.#options, ...(await this.#options.live?.()) };
  }

  async #call(method: string, body: Record<string, unknown>, token = this.#options.botToken): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await this.#fetch(`${this.#api}/${method}`, {
        method: "POST",
        ...(FORM_METHODS.has(method)
          ? { headers: { Authorization: `Bearer ${token}` }, body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])) }
          : { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) }),
      });
      if (res.status === 429) {
        await Bun.sleep(Number(res.headers.get("retry-after") ?? "1") * 1000);
        continue;
      }
      const json = z.looseObject({ ok: z.boolean(), error: z.string().optional() }).parse(await res.json());
      if (!json.ok) throw new Error(`Slack ${method} failed: ${json.error ?? res.status}`);
      return json;
    }
    throw new Error(`Slack ${method} stayed rate limited`);
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    const auth = await this.#call("auth.test", {});
    this.#botUserId = typeof auth.user_id === "string" ? auth.user_id : null;
    this.#botId = typeof auth.bot_id === "string" ? auth.bot_id : null;
    if (this.#botUserId) this.#host.bot(this.#botUserId);
    await this.#connect();
  }

  stop(): void {
    this.#running = false;
    this.#ws?.close(1000);
    this.#ws = null;
  }

  /** Uploads the files and shares them as one message, with `comment` (mrkdwn) above them when given. */
  async #uploadFiles(channel: string, filePaths: string[], threadTs?: string | null, comment?: string): Promise<string[]> {
    const files: Array<{ id: string; title: string }> = [];
    for (const filePath of filePaths) {
      const bytes = readFileSync(filePath);
      const filename = basename(filePath);
      const start = await this.#call("files.getUploadURLExternal", { filename, length: bytes.byteLength });
      const uploadUrl = String(start.upload_url ?? "");
      const fileId = String(start.file_id ?? "");
      if (!uploadUrl || !fileId) throw new Error("Slack files.getUploadURLExternal returned no upload_url");
      const up = await this.#fetch(uploadUrl, { method: "POST", body: bytes });
      if (!up.ok) throw new Error(`Slack file upload failed: HTTP ${up.status}`);
      files.push({ id: fileId, title: filename });
    }
    await this.#call("files.completeUploadExternal", {
      files,
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(comment ? { initial_comment: comment } : {}),
    });
    // Slack shares the files a moment after the upload completes; the share carries the message ts.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const ts = sharedTs(await this.#call("files.info", { file: files[0]!.id }), channel);
      if (ts.length) return ts;
      await Bun.sleep(500);
    }
    return [];
  }

  /**
   * Posts text (and uploads any `MEDIA:/path` files), split to Slack's size; `threadTs` replies in that thread.
   * `blocks` (Block Kit, e.g. a chart) post as one message with the text as its fallback; `noPreviews` turns off link previews.
   */
  async post(channel: string, rawText: string, threadTs?: string | null, blocks?: Array<Record<string, unknown>>, noPreviews = false): Promise<string[]> {
    const { text, media } = extractMediaLines(rawText);
    const ids: string[] = [];
    const messages = blocks?.length
      ? [{ text: slackMrkdwn(slackMentions(text, this.#names)).slice(0, SLACK_LIMIT), blocks }]
      : text ? slackPosts(slackMentions(text, this.#names)) : [];
    // Text that fits one plain message rides on the files as their comment, so they post as one message.
    const comment = media.length && messages.length === 1 && !("blocks" in messages[0]!) ? messages[0]!.text : undefined;
    if (comment !== undefined) {
      const shared = await this.#uploadFiles(channel, media, threadTs, comment);
      for (const ts of shared) await this.#logSent(channel, ts, threadTs, rawText);
      return shared;
    }
    for (const message of messages) {
      const sent = await this.#call("chat.postMessage", {
        channel, ...message, ...(threadTs ? { thread_ts: threadTs } : {}), ...(noPreviews ? { unfurl_links: false, unfurl_media: false } : {}),
      });
      ids.push(String(sent.ts));
      await this.#logSent(channel, String(sent.ts), threadTs, message.text);
    }
    if (media.length) {
      for (const ts of await this.#uploadFiles(channel, media, threadTs)) await this.#logSent(channel, ts, threadTs, media.map((m) => `MEDIA:${m}`).join("\n"));
    }
    return ids;
  }

  #logSent(channel: string, ts: string, threadTs: string | null | undefined, text: string): Promise<void> {
    return this.#log({ kind: "sent", channel, messageId: ts, threadId: threadTs, userId: this.#botUserId, text });
  }

  /** Rewrites the message at `ts` with new markdown, converted the same way a post is; it must fit in one message. */
  async update(channel: string, ts: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void> {
    const posts = blocks?.length
      ? [{ text: slackMrkdwn(slackMentions(text, this.#names)).slice(0, SLACK_LIMIT), blocks }]
      : slackPosts(slackMentions(text, this.#names));
    if (posts.length !== 1) throw new Error("That text needs more than one Slack message, so it can't replace a single message");
    // Without `blocks: []` an edit of a table message would keep the old table under the new text.
    await this.#call("chat.update", { channel, ts, blocks: [], ...posts[0] });
    await this.#log({ kind: "edited", channel, messageId: ts, userId: this.#botUserId, text });
  }

  /** Deletes the bot's message at `ts`. */
  async remove(channel: string, ts: string): Promise<void> {
    await this.#call("chat.delete", { channel, ts });
    await this.#log({ kind: "deleted", channel, messageId: ts, userId: this.#botUserId });
  }

  /** Saves a Slack file (by id, or its `url_private_download`) into `dir` and returns the path. */
  async downloadFile(file: string, dir: string): Promise<string> {
    let url = file;
    let name = basename(new URL(file, FILES_ORIGIN).pathname) || "file";
    if (!/^https?:/.test(file)) {
      // files.info rejects a JSON body.
      const res = await this.#fetch(`${this.#api}/files.info`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ file }),
      });
      const info = z.looseObject({ ok: z.boolean(), error: z.string().optional(), file: z.looseObject({ name: z.string().optional(), url_private_download: z.string().optional() }).optional() })
        .parse(await res.json());
      if (!info.ok || !info.file?.url_private_download) throw new Error(`Slack files.info failed: ${info.error ?? "no download url"}`);
      url = info.file.url_private_download;
      name = info.file.name ?? name;
    }
    if (new URL(url).origin !== FILES_ORIGIN) throw new Error(`Slack files only download from ${FILES_ORIGIN}`);
    // fetch drops the token when a redirect leaves this origin.
    const res = await this.#fetch(url, { headers: { Authorization: `Bearer ${this.#options.botToken}` } });
    // Slack answers a bad token or a missing scope with its sign-in page, not an error status.
    if (!res.ok || (res.headers.get("content-type") ?? "").startsWith("text/html")) throw new Error(`Slack file download failed: HTTP ${res.status}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, basename(name));
    writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
    return path;
  }

  /** Marks a message as seen with :eyes: and returns how to clear it; neither step ever fails the turn. */
  #markSeen(event: SlackMessage): () => Promise<void> {
    const reaction = { channel: event.channel, timestamp: event.ts, name: "eyes" };
    const added = this.#call("reactions.add", reaction).then(() => true, (error: unknown) => {
      console.error("slack: marking a message as seen failed", error);
      return false;
    });
    return async () => {
      if (!(await added)) return;
      await this.#call("reactions.remove", reaction).catch((error: unknown) => console.error("slack: clearing the seen mark failed", error));
    };
  }

  async directMessage(userId: string) {
    const dm = await this.#call("conversations.open", { users: userId });
    return z.object({ id: z.string().regex(/^D[A-Z0-9]+$/) }).parse(dm.channel).id;
  }

  /** Delivers text (cron, notifications) to `channel` or `channel:thread`, or the home channel. */
  async deliver(target: string | null, text: string, threadTs?: string | null): Promise<void> {
    await this.send(target, text, threadTs);
  }

  /** Like `deliver`, with optional Block Kit blocks, and returns the ts of each message posted. */
  async send(target: string | null, text: string, threadTs?: string | null, blocks?: Array<Record<string, unknown>>, noPreviews = false): Promise<string[]> {
    if (text.trim() === SLACK_NO_REPLY && !blocks?.length) return [];
    const raw = target ?? this.#options.homeChannel;
    if (!raw) throw new Error("Set SLACK_HOME_CHANNEL to deliver there");
    const [channel, thread] = raw.split(":");
    return this.post(channel!, text, threadTs ?? thread ?? (target ? null : this.#options.homeThread), blocks, noPreviews);
  }

  async #connect(): Promise<void> {
    if (!this.#running) return;
    let url: string;
    try {
      const opened = await this.#call("apps.connections.open", {}, this.#options.appToken);
      url = String(opened.url);
    } catch (error) {
      console.error("slack: couldn't open a socket mode connection", error);
      this.#reconnectLater();
      return;
    }
    const ws = new WebSocket(url);
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      if (this.#ws === ws && typeof event.data === "string") this.#onFrame(ws, event.data);
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#reconnectLater();
    });
  }

  #reconnectLater(): void {
    if (!this.#running) return;
    const delay = Math.min(1000 * 2 ** this.#attempt, 60_000);
    this.#attempt += 1;
    setTimeout(() => void this.#connect(), delay);
  }

  #onFrame(ws: WebSocket, data: string): void {
    const parsed = EnvelopeSchema.safeParse(JSON.parse(data));
    if (!parsed.success) return;
    const envelope = parsed.data;
    if (envelope.envelope_id) ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    if (envelope.type === "hello") {
      this.#attempt = 0;
      return;
    }
    if (envelope.type === "disconnect") {
      ws.close(1000);
      return;
    }
    if (envelope.type !== "events_api") return;
    const event = z.looseObject({ event: z.unknown() }).safeParse(envelope.payload);
    const reaction = event.success ? ReactionEventSchema.safeParse(event.data.event) : null;
    if (reaction?.success) {
      const r = reaction.data;
      // The bot's own :eyes: stay out; everyone else's reactions are kept, any emoji.
      if (r.user !== this.#botUserId) void this.#log({ kind: r.type, channel: r.item.channel, targetId: r.item.ts, userId: r.user, detail: r.reaction, raw: r });
      void this.#onReaction(r).catch((error: unknown) => console.error("slack: saving a vote failed", error));
      return;
    }
    const change = event.success ? ChangeEventSchema.safeParse(event.data.event) : null;
    if (change?.success) {
      void this.#onChange(change.data);
      return;
    }
    const message = event.success ? MessageEventSchema.safeParse(event.data.event) : null;
    if (message?.success) void this.#onMessage(message.data);
  }

  /** Logs someone's edit or delete; the bot's own were logged when it made them. */
  async #onChange(event: z.infer<typeof ChangeEventSchema>): Promise<void> {
    const author = event.message ?? event.previous_message;
    if (author && (author.user === this.#botUserId || (!!author.bot_id && author.bot_id === this.#botId))) return;
    if (event.subtype === "message_changed") {
      const m = event.message;
      await this.#log({ kind: "edited", channel: event.channel, messageId: m?.ts, threadId: m?.thread_ts, userId: m?.user ?? m?.bot_id, text: m?.text, raw: event });
    } else {
      await this.#log({ kind: "deleted", channel: event.channel, messageId: event.deleted_ts ?? event.previous_message?.ts, userId: event.previous_message?.user, raw: event });
    }
  }

  /** A 👍 or 👎 on one of the bot's messages is a vote on that reply; taking it off takes the vote back. */
  async #onReaction(event: z.infer<typeof ReactionEventSchema>): Promise<void> {
    const vote = voteOf(event.reaction);
    if (!vote || event.item.type !== "message" || !this.#botUserId || event.item_user !== this.#botUserId) return;
    const { channel, ts } = event.item;
    const votes = this.#host.votes;
    if (event.type === "reaction_removed") {
      await votes.retract("slack", channel, ts, event.user, vote);
      return;
    }
    await votes.cast({ platform: "slack", channel, messageId: ts, voter: event.user, voterName: await this.#displayName({ user: event.user }),
      vote, text: await this.#messageText(channel, ts) });
  }

  /** One message's text, top-level or in a thread; null when Slack won't say. */
  async #messageText(channel: string, ts: string): Promise<string | null> {
    try {
      // conversations.replies finds a message in a thread too, and rejects a JSON body.
      const res = await this.#fetch(`${this.#api}/conversations.replies`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ channel, ts, limit: "1", inclusive: "true" }),
      });
      const json = z.looseObject({ messages: z.array(z.looseObject({ ts: z.string(), text: z.string().default("") })).default([]) }).parse(await res.json());
      return json.messages.find((m) => m.ts === ts)?.text ?? null;
    } catch (error) {
      console.error("slack: couldn't read the voted message", error);
      return null;
    }
  }

  /** A mention arrives as both `message` and `app_mention`; only the first counts. */
  #firstTime(key: string): boolean {
    if (this.#seen.has(key)) return false;
    this.#seen.add(key);
    if (this.#seen.size > 1000) this.#seen.delete(this.#seen.values().next().value!);
    return true;
  }

  #replyKey(channel: string, ts: string): string {
    return `slack-reply:${this.#host.profile}:${channel}:${ts}`;
  }

  /** Adds a row to the platform log under this bot's profile. */
  #log(event: Omit<LogEvent, "platform">): Promise<void> {
    return this.#host.log({ platform: "slack", ...event });
  }

  /** A channel's display name (#name, or the person's name for a DM), for the portal's Gateway log. */
  async channelName(channel: string): Promise<string | null> {
    // conversations.info, like other read methods, takes a form body.
    const res = await this.#fetch(`${this.#api}/conversations.info`, {
      method: "POST", headers: { Authorization: `Bearer ${this.#options.botToken}` }, body: new URLSearchParams({ channel }),
    });
    const info = z.looseObject({ ok: z.boolean(), channel: z.looseObject({ name: z.string().optional(), is_im: z.boolean().optional(),
      user: z.string().optional() }).optional() }).parse(await res.json());
    const c = info.channel;
    if (c?.is_im) return c.user ? this.#displayName({ user: c.user }) : null;
    return c?.name ? `#${c.name}` : null;
  }

  /** Logs what was decided about an incoming message. */
  #decided(event: SlackMessage, detail: string, reason?: string | null): Promise<void> {
    return this.#log({ kind: "decision", channel: event.channel, threadId: event.thread_ts, targetId: event.ts, userId: event.user ?? event.bot_id, detail, reason });
  }

  /** Why a message is no new message from someone else with access; null when it is one. */
  async #notNewUserMessage(event: SlackMessage): Promise<string | null> {
    if (event.type !== "message" && event.type !== "app_mention") return "not a message";
    const sender = event.user ?? event.bot_id;
    if (!sender || sender === this.#botUserId || (event.bot_id && event.bot_id === this.#botId)) return "own message";
    if (event.bot_id && !((await this.#settings()).allowBots ?? true)) return "bots not allowed";
    if (event.subtype && event.subtype !== "file_share" && event.subtype !== "thread_broadcast" && event.subtype !== "bot_message") return `subtype ${event.subtype}`;
    if (!this.#firstTime(`${event.channel}:${event.ts}`)) return DUPLICATE;
    const allowed = await this.#host.access("slack-users");
    if (allowed.length > 0 && !allowed.includes(sender)) {
      // A bot gets no note: two bots answering each other's notes would never stop.
      if (!event.bot_id) void this.#tellNoAccess(event, sender).catch((error: unknown) => console.error("slack: sending the no-access note failed", error));
      return "no access";
    }
    return null;
  }

  /**
   * Tells someone without access who DMs or tags the bot, once a week at most, who can let them in,
   * and lets the home channel know they asked. Chatter the bot only overheard gets nothing.
   */
  async #tellNoAccess(event: SlackMessage, sender: string): Promise<void> {
    if (event.channel_type !== "im" && !this.#mentioned(event)) return;
    const key = `slack-no-access:${this.#host.profile}:${sender}`;
    const told = Number(await this.#host.kv.get(key));
    if (told && Date.now() - told < NO_ACCESS_COOLDOWN_MS) return;
    await this.#host.kv.set(key, String(Date.now()));
    const owner = (await this.#host.access("slack-admins"))[0];
    const settings = await this.#settings();
    const note = (settings.noAccessNote ?? NO_ACCESS_NOTE).replaceAll("{owner}", owner ? `<@${owner}>` : "the bot's owner");
    await this.post(event.channel, note, event.channel_type === "im" ? null : event.thread_ts ?? event.ts);
    const home = this.#options.homeChannel;
    if ((settings.notifyAccessRequests ?? true) && home) {
      const name = await this.#displayName(event);
      await this.post(home, `<@${sender}>${name ? ` (${name})` : ""} messaged me without access. tell nako to add them to let them in.`, this.#options.homeThread ?? null);
    }
  }

  #mentioned(event: Pick<SlackMessage, "text">): boolean {
    return this.#botUserId !== null && event.text.includes(`<@${this.#botUserId}>`);
  }

  /** Whether the message tags the bot or says one of the names it goes by. */
  async #named(event: Pick<SlackMessage, "text">): Promise<boolean> {
    return this.#mentioned(event) || saysName(event.text, await slackNames({ getKv: (key) => this.#host.kv.get(key) }, this.#host.profile));
  }

  async #freeResponse(event: SlackMessage): Promise<boolean> {
    return ((await this.#settings()).freeResponseChannels ?? []).includes(event.channel);
  }

  /** Whether the message was for the bot, rather than chatter it overheard in a free-response channel. */
  async #addressed(event: SlackMessage): Promise<boolean> {
    return event.channel_type === "im" || !(await this.#freeResponse(event)) || this.#mentioned(event);
  }

  /** Accept only addressed conversations, and continue the original chat under a bot reply; otherwise why not. */
  async #chatFor(event: SlackMessage): Promise<{ chatId: string } | { skip: string }> {
    const skip = await this.#notNewUserMessage(event);
    if (skip) return { skip };
    const chat = slackChatId(event);
    if (event.channel_type === "im") return { chatId: chat };
    const settings = await this.#settings();
    const freeResponse = (settings.freeResponseChannels ?? []).includes(event.channel);
    if (freeResponse && !event.thread_ts) return { chatId: event.channel };
    if (event.thread_ts) {
      const original = await this.#host.kv.get(this.#replyKey(event.channel, event.thread_ts));
      if (original) return { chatId: original };
      // Slack identifies the parent author even for replies posted before this mapping existed.
      if (this.#botUserId && event.parent_user_id === this.#botUserId) return { chatId: chat };
    }
    if (!(settings.requireMention ?? true) || freeResponse || await this.#named(event)) return { chatId: chat };
    if (!event.thread_ts) return { skip: "not addressed" };
    return await this.#host.chats.find("slack", chat) || await this.#postedIn(event) ? { chatId: chat } : { skip: "not addressed" };
  }

  /** Whether the bot has a message in this thread, however it got there (a turn, a cron script, a send). */
  async #postedIn(event: SlackMessage): Promise<boolean> {
    try {
      // conversations.replies rejects a JSON body.
      const res = await this.#fetch(`${this.#api}/conversations.replies`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ channel: event.channel, ts: event.thread_ts!, limit: "200" }),
      });
      const json = z.looseObject({ messages: z.array(z.looseObject({ user: z.string().optional(), bot_id: z.string().optional() })).default([]) })
        .parse(await res.json());
      return json.messages.some((m) => (this.#botUserId && m.user === this.#botUserId) || (this.#botId && m.bot_id === this.#botId));
    } catch (error) {
      console.error("slack: couldn't read the thread to see whether the bot is in it", error);
      return false;
    }
  }

  async #download(files: SlackMessage["files"]) {
    return Promise.all(
      files
        .filter((f) => f.url_private_download && new URL(f.url_private_download).origin === FILES_ORIGIN)
        .map(async (f) => {
          const res = await this.#fetch(f.url_private_download!, { headers: { Authorization: `Bearer ${this.#options.botToken}` } });
          return { filename: f.name ?? "file", content_type: f.mimetype, data: new Uint8Array(await res.arrayBuffer()) };
        }),
    );
  }

  /** Earlier messages of a thread the chat starts in the middle of, such as one under a cron post. */
  async #threadContext(event: SlackMessage): Promise<string> {
    try {
      const lines = await this.#earlier(event, 50);
      return lines.length ? `[Thread context: earlier messages in this Slack thread]\n${lines.join("\n")}\n[End of thread context]\n\n` : "";
    } catch (error) {
      console.error("slack: couldn't read the thread history", error);
      return "";
    }
  }

  /** A channel's recent top-level messages, or one thread's, straight from Slack, newest first. */
  async history(channel: string, threadTs?: string | null, limit = 50): Promise<Array<{ ts: string; user: string | null; text: string; thread_ts: string | null }>> {
    // conversations.replies and conversations.history reject a JSON body.
    const [method, params] = threadTs ? ["conversations.replies", { channel, ts: threadTs }] : ["conversations.history", { channel }];
    const res = await this.#fetch(`${this.#api}/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.#options.botToken}` },
      body: new URLSearchParams({ ...params, limit: String(limit) }),
    });
    const json = z.looseObject({ ok: z.boolean(), error: z.string().optional(), messages: z.array(z.looseObject({
      ts: z.string(), user: z.string().optional(), bot_id: z.string().optional(), text: z.string().default(""), thread_ts: z.string().optional(),
    })).default([]) }).parse(await res.json());
    if (!json.ok) throw new Error(`Slack ${method} failed: ${json.error ?? res.status}`);
    return json.messages.map((m) => ({ ts: m.ts, user: m.user ?? m.bot_id ?? null, text: m.text, thread_ts: m.thread_ts ?? null }))
      .toSorted((x, y) => Number(y.ts) - Number(x.ts)).slice(0, limit);
  }

  /** The messages before this one in its thread, or in its channel when it's top-level, oldest first, one line each. */
  async #earlier(event: SlackMessage, limit: number): Promise<string[]> {
    // conversations.replies and conversations.history reject a JSON body.
    const [method, params] = event.thread_ts
      ? ["conversations.replies", { channel: event.channel, ts: event.thread_ts }]
      : ["conversations.history", { channel: event.channel, latest: event.ts }];
    const res = await this.#fetch(`${this.#api}/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.#options.botToken}` },
      body: new URLSearchParams({ ...params, limit: String(limit) }),
    });
    const json = z.looseObject({ ok: z.boolean(), messages: z.array(z.looseObject({ ts: z.string(), user: z.string().optional(), text: z.string().default("") })).default([]) }).parse(await res.json());
    const messages = json.messages
      .filter((m) => Number(m.ts) < Number(event.ts) && m.text.trim())
      .toSorted((a, b) => Number(a.ts) - Number(b.ts))
      .slice(-limit);
    return Promise.all(messages.map(async (m) => {
      if (m.user && m.user === this.#botUserId) return `you (bot): ${m.text.trim()}`;
      const name = m.user ? await this.#displayName({ user: m.user }) : null;
      return `<@${m.user ?? "unknown"}>${name ? ` (${name})` : ""}: ${m.text.trim()}`;
    }));
  }

  /**
   * Asks the judge whether a message is worth a turn. Anything it can't decide (no model,
   * an error, a reply it can't read) goes through, so a broken judge never makes the bot go quiet.
   */
  async #judged(event: SlackMessage, message: Inbound): Promise<SlackVerdict | null> {
    const judge = this.#host.judgeSlack;
    if (!judge) return null;
    try {
      const session = await this.#overheard(event, message)
        ? await this.#host.chats.ensure("slack", message.chatId, { chatType: message.chatType })
        : null;
      const recent = await this.#earlier(event, JUDGE_CONTEXT_MESSAGES).catch((error: unknown) => {
        console.error("slack judge: couldn't read recent messages", error);
        return [];
      });
      const verdict = await judge({ sessionId: session?.id ?? null, chatId: message.chatId, channel: event.channel, recent: recent.join("\n"), message: message.text, tagged: this.#mentioned(event) });
      console.log(`slack judge: ${verdict ? (verdict.respond ? "respond" : "skip") : "undecided, passing through"} ${event.channel}/${event.ts}${verdict?.reason ? `: ${verdict.reason}` : ""}`);
      await this.#decided(event, verdict ? (verdict.respond ? "judge respond" : "judge skip") : "judge undecided", verdict?.reason);
      return verdict;
    } catch (error) {
      console.error("slack judge: failed, passing the message through", error);
      await this.#decided(event, "judge failed", String(error));
      return null;
    }
  }

  /**
   * Whether the chat hears a message even when the judge skips it. A passing mention in a channel or
   * thread the bot isn't in opens no chat, since having one would make it follow that thread.
   */
  async #overheard(event: SlackMessage, message: Inbound): Promise<boolean> {
    return await this.#freeResponse(event) || !(await this.#named(event))
      || !!(await this.#host.chats.find("slack", message.chatId));
  }

  async #displayName(event: Pick<SlackMessage, "user" | "username">): Promise<string | null> {
    if (!event.user) return event.username ?? null;
    const cached = this.#names.get(event.user);
    if (cached) return cached;
    try {
      // users.info, like other read methods, ignores a JSON body.
      const res = await this.#fetch(`${this.#api}/users.info`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ user: event.user }),
      });
      const json = z.looseObject({ user: z.looseObject({ name: z.string().optional(), real_name: z.string().optional(),
        profile: z.looseObject({ display_name: z.string().optional() }).optional() }).optional() }).parse(await res.json());
      const name = json.user?.profile?.display_name || json.user?.real_name || json.user?.name || event.username;
      if (name) this.#names.set(event.user, name);
      return name ?? null;
    } catch (error) {
      console.error("slack: couldn't look up the sender", error);
      return event.username ?? null;
    }
  }

  /** Who is speaking and where, verified by Slack rather than claimed in the message text. */
  async #origin(event: SlackMessage, name: string | null): Promise<string> {
    const sender = event.user ? `<@${event.user}>` : `bot ${event.bot_id}`;
    const where = event.channel_type === "im" ? `DM ${event.channel}`
      : `${event.thread_ts ? `thread ${event.thread_ts}` : "top-level"} in channel ${event.channel}${this.#mentioned(event) ? " (mentioned you)" : await this.#freeResponse(event) ? " (free-response: reply only if relevant, else NO_REPLY)" : ""}`;
    const owner = !event.bot_id && event.user && event.user === this.#options.myAccount;
    return `[Slack: from ${sender}${owner ? ", the profile owner" : ""}${name ? ` (${name})` : ""}${event.bot_id ? ", a bot" : ""}; ${where}; you are <@${this.#botUserId ?? "unknown"}>]\n`;
  }

  /** Logs a message from someone else, then the chat it continues; null, with the reason logged, when it gets none. */
  async #logged(event: SlackMessage): Promise<string | null> {
    // A mention also arrives as `app_mention`; the `message` copy is the one logged.
    const own = event.user === this.#botUserId || (!!event.bot_id && event.bot_id === this.#botId);
    if (event.type === "message" && !own) {
      await this.#log({ kind: "message", channel: event.channel, messageId: event.ts, threadId: event.thread_ts, userId: event.user ?? event.bot_id,
        userName: event.user ? await this.#displayName(event) : event.username, text: event.text, raw: event });
    }
    const route = await this.#chatFor(event);
    if ("chatId" in route) return route.chatId;
    if (!own && route.skip !== DUPLICATE) await this.#decided(event, "ignored", route.skip);
    return null;
  }

  async #onMessage(event: SlackMessage): Promise<void> {
    const chatId = await this.#logged(event);
    if (!chatId) return;
    const said = unalias((this.#botUserId ? event.text.replaceAll(`<@${this.#botUserId}>`, "") : event.text).trim());
    const files = await this.#download(event.files);
    if (!said && files.length === 0) {
      await this.#decided(event, "ignored", "empty");
      return;
    }
    const opening = event.thread_ts && !(await this.#host.chats.find("slack", chatId));
    const displayName = await this.#displayName(event);
    const command = SLACK_COMMANDS.has(said.split(/\s+/)[0]!);
    if (command && !(event.user && !event.bot_id && (await this.#host.access("slack-admins")).includes(event.user))) {
      await this.post(event.channel, "only the owner can run commands here.", event.thread_ts ?? null)
        .catch((error: unknown) => console.error("slack: sending failed", error));
      await this.#decided(event, "ignored", "command from someone other than the owner");
      return;
    }
    // Commands go through bare so the command handler sees them; everything else names its sender.
    const text = command ? said : `${await this.#origin(event, displayName)}${opening ? await this.#threadContext(event) : ""}${said}`;
    const isDm = event.channel_type === "im";
    const threadTs = event.thread_ts ?? null;
    try {
      await this.#settled(
        event,
        {
          platform: "slack",
          chatId,
          text,
          files,
          userId: event.user ?? event.bot_id,
          displayName,
          replyThread: threadTs,
          chatType: isDm ? "dm" : chatId === event.channel ? "channel" : "thread",
        },
        this.#sink(event.channel, threadTs, chatId, await this.#addressed(event), event.ts),
        command,
      );
    } catch (error) {
      console.error("slack: handling a message failed", error);
    }
  }

  /**
   * Hands a message to the runtime and waits for the turn that answers it, whether it started that
   * turn or joined it. A DM or a command goes straight through; anything else asks the judge first,
   * and a message it skips is at most saved to the chat. Only an explicit RESPOND gets :eyes:.
   */
  async #settled(event: SlackMessage, message: Inbound, sink: TurnSink, command: boolean): Promise<void> {
    const direct = command || event.channel_type === "im";
    const verdict = direct ? null : await this.#judged(event, message);
    if (verdict?.respond === false) {
      if (await this.#overheard(event, message)) await this.#host.chats.record(message);
      return;
    }
    const clearSeen = verdict?.respond ? this.#markSeen(event) : null;
    try {
      const { accepted, done } = await this.#host.chats.accept(message, sink);
      await this.#decided(event, accepted.delivery === "started" ? "turn" : accepted.delivery === "queued" ? "joined turn" : "stopped turn");
      if (accepted.delivery === "queued") await this.#turns.get(message.chatId)?.catch(() => undefined);
      if (accepted.delivery !== "started") return;
      this.#turns.set(message.chatId, done);
      try {
        await done;
      } finally {
        if (this.#turns.get(message.chatId) === done) this.#turns.delete(message.chatId);
      }
    } finally {
      await clearSeen?.();
    }
  }

  /** Older paused turns stored no reply destination; keep their original routing. */
  resumeSink(chatId: string, replyThread?: string | null): TurnSink {
    const [channel, legacyThread] = chatId.split(":");
    return this.#sink(channel!, replyThread === undefined ? legacyThread ?? null : replyThread, chatId);
  }

  /**
   * Posts a turn's reply once it's finished; Slack replies don't stream. A failed turn never shows
   * its error where it was asked: the home channel gets the error, and the asker a short note when
   * the message was for the bot.
   */
  #sink(channel: string, threadTs: string | null, chatId: string, addressed = true, sourceTs: string | null = null): TurnSink {
    const decided = (detail: string, reason: string | null, sessionId: string) =>
      this.#log({ kind: "decision", channel, threadId: threadTs, targetId: sourceTs, sessionId, detail, reason });
    return {
      finished: async (session, result) => {
        if (!result.text || result.text.trim() === SLACK_NO_REPLY) {
          await decided("no reply", null, session.id);
          return;
        }
        try {
          if (result.outcome === "failure") {
            await decided("turn failed", result.text, session.id);
            const home = this.#options.homeChannel;
            if (home && home !== channel) await this.post(home, `a turn in ${chatId} failed: ${result.text}`, this.#options.homeThread ?? null);
            if (home === channel) await this.post(channel, result.text, threadTs);
            else if (addressed) await this.post(channel, TURN_FAILED_NOTE, threadTs);
            return;
          }
          const ids = await this.post(channel, result.text, threadTs);
          for (const id of ids) await this.#log({ kind: "decision", channel, messageId: id, threadId: threadTs, targetId: sourceTs, sessionId: session.id, detail: "replied" });
          await this.#host.votes.rememberSent("slack", channel, ids, session.id);
          if (!threadTs) {
            for (const id of ids) await this.#host.kv.set(this.#replyKey(channel, id), chatId);
          }
        } catch (error) {
          console.error("slack: sending failed", error);
        }
      },
    };
  }
}
