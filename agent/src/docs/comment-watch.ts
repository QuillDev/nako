/**
 * Drive comment watcher: polls comments on the files Nako watches and hands new asks to each file's home thread.
 * The list and every file's progress live in the kv table; a send goes through a durable outbox entry, and its
 * comment ids count as seen only once the home thread has the message.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { SessionStore } from "../db/sessions.ts";
import { DOC_MIME, type DriveComment, type DriveCommentReply, type DriveFileMeta, RealGoogleBackend, SLIDES_MIME, SHEET_MIME, googleTokenPath } from "./google.ts";
import { resolveDocStoreRoot } from "./index-reader.ts";

export const COMMENT_WATCH_INTERVAL_MS = 120_000;
const MIN_COMMENT_WATCH_INTERVAL_MS = 30_000;

export const JUDGE_PROMPT = [
  'You decide whether Nako, an AI assistant, should act on a Google Drive file comment. Nako replies in comments from its own Google account and starts each reply with "nako here". The comment already mentions Nako or is a reply in a thread Nako is in.',
  "Answer RESPOND only if the new text asks Nako a question or asks Nako to do something (change the file, check a number, explain a line), or follows up on Nako's earlier reply with a question or ask.",
  "Answer SKIP for notes, reminders, policy notes, to-dos for later or for someone else, thanks, acknowledgments, and people talking to each other.",
  "Reply with RESPOND or SKIP alone on the first line, then one short reason on the second line.",
].join("\n");

const WatchedFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  mime_type: z.string().default(""),
  home: z.string(),
  added_at: z.number(),
});
const CheckSchema = z.object({ checked_at: z.number().nullable(), error: z.string().nullable() });
export type WatchedFile = z.infer<typeof WatchedFileSchema> & z.infer<typeof CheckSchema> & { url: string };

const OutboxSchema = z.object({ home: z.string(), text: z.string(), marker: z.string(), ids: z.array(z.string()) });

export type CommentVerdict = { respond: boolean; reason: string } | null;

export type CommentWatchBackend = {
  getFileMeta(fileId: string): Promise<DriveFileMeta>;
  listComments(fileId: string): Promise<DriveComment[]>;
  accountEmail(): Promise<string>;
};

/** A Drive file id from a bare id or any docs.google.com / drive.google.com link. */
export function driveFileId(input: string): string | null {
  const raw = input.trim();
  if (/^[\w-]{20,}$/.test(raw)) return raw;
  const match = raw.match(/\/d\/([\w-]{20,})/) ?? raw.match(/[?&]id=([\w-]{20,})/);
  return match?.[1] ?? null;
}

export function fileUrl(id: string, mimeType: string): string {
  if (mimeType === SHEET_MIME) return `https://docs.google.com/spreadsheets/d/${id}/edit`;
  if (mimeType === DOC_MIME) return `https://docs.google.com/document/d/${id}/edit`;
  if (mimeType === SLIDES_MIME) return `https://docs.google.com/presentation/d/${id}/edit`;
  return `https://drive.google.com/file/d/${id}/view`;
}

export function commentUrl(file: Pick<WatchedFile, "id" | "mime_type">, commentId: string): string {
  return `${fileUrl(file.id, file.mime_type).replace(/\/view$/, "/edit")}?disco=${encodeURIComponent(commentId)}`;
}

/** Nako's own text in a thread. */
export function isNakoText(text: string | undefined): boolean {
  const t = (text ?? "").trim().toLowerCase();
  return t.startsWith("nako here") || t.startsWith("reopening, see above");
}

const MENTION = /\bnako\b/i;

/** Whether a comment names Nako or @-mentions the Google account Nako comments as. */
export function mentionsNako(text: string, email: string): boolean {
  return MENTION.test(text) || (email !== "" && text.toLowerCase().includes(email.toLowerCase()));
}

/** The Google account the doc sync reads Drive with: the first one in its config, else the default token. */
export function commentWatchAccount(profileHome: string): string | null {
  try {
    const cfg = JSON.parse(readFileSync(join(resolveDocStoreRoot(profileHome), "config.json"), "utf8")) as { accounts?: Record<string, unknown> };
    const first = Object.keys(cfg.accounts ?? {})[0];
    return first && first !== "default" ? first : null;
  } catch {
    return null;
  }
}

export function googleBackendFor(profileHome: string): RealGoogleBackend | null {
  const account = commentWatchAccount(profileHome);
  return existsSync(googleTokenPath(profileHome, account)) ? new RealGoogleBackend(profileHome, account) : null;
}

/** One queue per profile for changes to the watched list, shared by every store object in this process. */
const listWrites = new Map<string, Promise<unknown>>();

/** The watched-files list and each file's seen ids, outbox and Nako replies, per profile. */
export class CommentWatchStore {
  readonly #store: SessionStore;
  readonly #profile: string;

  constructor(store: SessionStore, profile: string) {
    this.#store = store;
    this.#profile = profile;
  }

  #key(...parts: string[]) {
    return ["comment_watch", this.#profile, ...parts].join(":");
  }

  async #json<T>(key: string, fallback: T): Promise<T> {
    const raw = await this.#store.getKv(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  }

  async list(): Promise<WatchedFile[]> {
    const rows = await this.#rows();
    const checks = await Promise.all(rows.map(async (row) => CheckSchema.parse(await this.#json(this.#key("check", row.id), { checked_at: null, error: null }))));
    return rows.map((row, i) => Object.assign(row, checks[i]!, { url: fileUrl(row.id, row.mime_type) }));
  }

  async #rows() {
    return z.array(WatchedFileSchema).parse(await this.#json(this.#key("files"), []));
  }

  async #save(rows: z.infer<typeof WatchedFileSchema>[]) {
    await this.#store.setKv(this.#key("files"), JSON.stringify(rows));
  }

  /** Runs a read-change-write of the list after every earlier one, so two changes at once can't undo each other. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const key = this.#key("files");
    const run = (listWrites.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    listWrites.set(key, run);
    return run;
  }

  /** Adds a file, or moves an already watched one to the new home thread. */
  async add(file: { id: string; name: string; mime_type: string; home: string }): Promise<WatchedFile> {
    const row = await this.#serial(async () => {
      const rows = await this.#rows();
      let found = rows.find((r) => r.id === file.id);
      if (found) Object.assign(found, file);
      else rows.push(found = { ...file, added_at: Date.now() / 1000 });
      await this.#save(rows);
      return found;
    });
    const check = CheckSchema.parse(await this.#json(this.#key("check", row.id), { checked_at: null, error: null }));
    return { ...row, ...check, url: fileUrl(row.id, row.mime_type) };
  }

  async remove(id: string): Promise<boolean> {
    const removed = await this.#serial(async () => {
      const rows = await this.#rows();
      if (!rows.some((r) => r.id === id)) return false;
      await this.#save(rows.filter((r) => r.id !== id));
      return true;
    });
    // A file added again later starts over: what came in meanwhile isn't sent.
    if (removed) for (const part of ["outbox", "seen", "posted", "check"]) await this.#store.deleteKv(this.#key(part, id));
    return removed;
  }

  /** Records a check in the file's own row, so a check never rewrites the list someone may be editing. */
  async checked(id: string, error: string | null) {
    await this.#store.setKv(this.#key("check", id), JSON.stringify({ checked_at: Date.now() / 1000, error }));
  }

  /** Comment and reply ids already handled; null before the file's first check. */
  async seen(id: string): Promise<Set<string> | null> {
    const ids = await this.#json<string[] | null>(this.#key("seen", id), null);
    return ids ? new Set(ids) : null;
  }

  async markSeen(id: string, ids: Iterable<string>) {
    const next = new Set([...((await this.seen(id)) ?? []), ...ids]);
    await this.#store.setKv(this.#key("seen", id), JSON.stringify([...next].toSorted()));
  }

  /** Nako's replies on a file, reply id to text; null before the file's first check. */
  async posted(id: string): Promise<Record<string, string> | null> {
    return this.#json<Record<string, string> | null>(this.#key("posted", id), null);
  }

  async setPosted(id: string, replies: Record<string, string>) {
    await this.#store.setKv(this.#key("posted", id), JSON.stringify(replies));
  }

  async outbox(id: string) {
    const raw = await this.#store.getKv(this.#key("outbox", id));
    return raw ? OutboxSchema.parse(JSON.parse(raw)) : null;
  }

  async setOutbox(id: string, entry: z.infer<typeof OutboxSchema> | null) {
    if (entry) await this.#store.setKv(this.#key("outbox", id), JSON.stringify(entry));
    else await this.#store.deleteKv(this.#key("outbox", id));
  }
}

export type CommentWatchDeps = {
  profile: string;
  profileHome: string;
  store: SessionStore;
  backend: () => CommentWatchBackend | null;
  judge: (input: { home: string; thread: string; text: string }) => Promise<CommentVerdict>;
  /** Sends a message into a portal thread as a new turn there. */
  sendToThread: (session: string, text: string) => Promise<void>;
  /** Posts into the owner's portal inbox. */
  notify: (text: string) => Promise<void>;
  /** Seconds between checks, read before each wait so a config change applies without a restart. */
  intervalSeconds?: () => Promise<number | undefined> | number | undefined;
};

type Candidate = { comment: DriveComment; reply: DriveCommentReply | null; text: string; thread: string; inThread: boolean };

function author(item: DriveCommentReply) {
  return item.author?.displayName ?? "someone";
}

function madeSinceWatched(file: WatchedFile, item: DriveCommentReply): boolean {
  return Date.parse(item.createdTime ?? "") / 1000 >= file.added_at;
}

/** Polls every watched file of one profile; one run at a time. */
export class CommentWatchService {
  readonly watched: CommentWatchStore;
  readonly #deps: CommentWatchDeps;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running = false;
  #inflight: Promise<void> | null = null;

  constructor(deps: CommentWatchDeps) {
    this.#deps = deps;
    this.watched = new CommentWatchStore(deps.store, deps.profile);
  }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(5_000);
  }

  stop() {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule(delayMs: number) {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.tick().finally(async () => this.#schedule(await this.#intervalMs()));
    }, delayMs);
    this.#timer.unref?.();
  }

  async #intervalMs(): Promise<number> {
    const seconds = await Promise.resolve(this.#deps.intervalSeconds?.()).catch(() => undefined);
    return seconds && Number.isFinite(seconds) ? Math.max(MIN_COMMENT_WATCH_INTERVAL_MS, seconds * 1000) : COMMENT_WATCH_INTERVAL_MS;
  }

  /** One pass over every watched file; a pass already running is joined, not repeated. */
  tick(): Promise<void> {
    if (this.#inflight) return this.#inflight;
    const job = this.#pass()
      .catch((error: unknown) => console.error("comment watch: check failed", error))
      .finally(() => {
        if (this.#inflight === job) this.#inflight = null;
      });
    this.#inflight = job;
    return job;
  }

  async #pass() {
    const files = await this.watched.list();
    if (files.length === 0) return;
    let backend: CommentWatchBackend | null | undefined;
    for (const file of files) {
      try {
        backend ??= this.#deps.backend();
        if (!backend) throw new Error("No Google sign-in for Drive on this profile");
        await this.#check(backend, file);
        await this.watched.checked(file.id, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`comment watch: ${file.name} failed:`, message);
        await this.watched.checked(file.id, message.slice(0, 500)).catch((e: unknown) => console.error("comment watch: couldn't save the error", e));
      }
    }
  }

  async #check(backend: CommentWatchBackend, file: WatchedFile) {
    // A send cut off last time goes out first, so its ids are seen before anything is judged again.
    await this.#flush(file);
    const comments = await backend.listComments(file.id);
    await this.#pingReplies(file, comments);

    let seen = await this.watched.seen(file.id);
    if (!seen) {
      // A file's first check takes stock: comments made before it was watched aren't sent.
      const items = comments.flatMap((c) => [c, ...(c.replies ?? [])]);
      seen = new Set(items.filter((item) => !madeSinceWatched(file, item)).map((item) => item.id));
      await this.watched.markSeen(file.id, seen);
    }
    const { fresh, candidates } = collect(comments, seen);
    const items = await this.#judged(file, candidates, candidates.length > 0 ? await backend.accountEmail() : "");

    if (items.length > 0) {
      const marker = `comment-watch:${createHash("sha256").update(`${file.id}\n${fresh.join("\n")}`).digest("hex").slice(0, 16)}`;
      await this.watched.setOutbox(file.id, { home: file.home, text: brief(file, items, marker), marker, ids: fresh });
      await this.#flush(file);
    } else if (fresh.length > 0) {
      await this.watched.markSeen(file.id, fresh);
    }
  }

  /** The brief line for each candidate the judge says Nako should act on; every verdict goes to the judge log. */
  async #judged(file: WatchedFile, candidates: Candidate[], email: string): Promise<string[]> {
    const items: string[] = [];
    for (const c of candidates) {
      const verdict = mentionsNako(c.text, email) || c.inThread
        ? (await this.#deps.judge({ home: file.home, thread: c.thread, text: c.text })) ?? { respond: true, reason: "judge couldn't decide" }
        : { respond: false, reason: "no nako mention and not a thread nako is in" };
      this.#log({ file: file.name, comment: c.comment.id, reply: c.reply?.id ?? null, who: author(c.reply ?? c.comment), text: c.text.slice(0, 300), verdict: verdict.respond ? "RESPOND" : "SKIP", why: verdict.reason });
      if (!verdict.respond) continue;
      items.push(c.reply
        ? `new reply ${c.reply.id} on comment ${c.comment.id} by ${author(c.reply)} at ${c.reply.createdTime}: ${c.text}\n  (thread so far: ${c.thread.slice(0, 600)})\n  (judge: ${verdict.reason})`
        : `new comment ${c.comment.id} by ${author(c.comment)} at ${c.comment.createdTime}: ${c.text}\n  (judge: ${verdict.reason})`);
    }
    return items;
  }

  /** Delivers a file's pending outbox entry once, to the file's current home: skipped when a home thread already has it. */
  async #flush(file: WatchedFile) {
    const entry = await this.watched.outbox(file.id);
    if (!entry) return;
    const delivered = (await this.#delivered(entry.home, entry.marker)) || (await this.#delivered(file.home, entry.marker));
    if (!delivered) await this.#deps.sendToThread(file.home, entry.text);
    await this.watched.markSeen(file.id, entry.ids);
    await this.watched.setOutbox(file.id, null);
  }

  async #delivered(home: string, marker: string): Promise<boolean> {
    const live = (await this.#deps.store.liveSession(home))?.id ?? home;
    const row = await this.#deps.store.db.selectFrom("messages").select("id")
      .where("session_id", "in", [...new Set([home, live])]).where("content", "like", `%${marker}%`).executeTakeFirst();
    return Boolean(row);
  }

  /** Pings the inbox for each Nako reply that is new or edited since the last check; the first check skips ones made before the file was watched. */
  async #pingReplies(file: WatchedFile, comments: DriveComment[]) {
    const before = await this.watched.posted(file.id);
    const now: Record<string, string> = {};
    const pings: Array<{ id: string; text: string; ping: string }> = [];
    for (const comment of comments) {
      for (const reply of comment.replies ?? []) {
        if (!reply.author?.me || reply.deleted || !isNakoText(reply.content)) continue;
        const text = reply.content ?? "";
        const told = before?.[reply.id];
        if (before ? told !== text : madeSinceWatched(file, reply)) {
          const verb = told === undefined ? "replied" : "edited a reply";
          pings.push({ id: reply.id, text, ping: `nako ${verb} on ${file.name}:\n\n${text}\n\n${commentUrl(file, comment.id)}` });
          if (told !== undefined) now[reply.id] = told;
        } else {
          now[reply.id] = text;
        }
      }
    }
    // Each reply counts as told only once its ping went out, so a failed ping is retried and a sent one isn't repeated.
    await this.watched.setPosted(file.id, now);
    for (const { id, text, ping } of pings) {
      await this.#deps.notify(ping);
      now[id] = text;
      await this.watched.setPosted(file.id, now);
    }
  }

  #log(entry: Record<string, unknown>) {
    const path = join(this.#deps.profileHome, "logs", "comment-watch.log");
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    } catch (error) {
      console.error("comment watch: couldn't write the judge log", error);
    }
  }
}

/** Comment and reply ids not seen yet, and the ones among them that could be an ask for Nako. */
function collect(comments: DriveComment[], seen: Set<string>): { fresh: string[]; candidates: Candidate[] } {
  const fresh: string[] = [];
  const candidates: Candidate[] = [];
  for (const comment of comments) {
    let inThread = (comment.replies ?? []).some((r) => isNakoText(r.content));
    let soFar = comment.content ?? "";
    if (!seen.has(comment.id)) {
      fresh.push(comment.id);
      if (!isNakoText(comment.content) && !comment.resolved && !comment.deleted) candidates.push({ comment, reply: null, text: comment.content ?? "", thread: "", inThread });
    }
    for (const reply of comment.replies ?? []) {
      if (!seen.has(reply.id)) {
        fresh.push(reply.id);
        if (reply.content && !reply.deleted && !isNakoText(reply.content)) candidates.push({ comment, reply, text: reply.content, thread: soFar, inThread });
      }
      soFar += `\n${author(reply)}: ${reply.content || reply.action || ""}`;
      if (isNakoText(reply.content)) inThread = true;
    }
  }
  return { fresh, candidates };
}

function brief(file: WatchedFile, items: string[], marker: string): string {
  return [
    `new comment activity on ${file.name} (${file.url}). you are this file's one home thread. `
    + "a judge already checked each item below names nako (or follows up in a thread nako is in) and asks for something. do it or answer it, then reply with what you did. "
    + "don't reply asking permission for file changes. only ask back if it's truly ambiguous, and ask quill here (not in the comment) before anything that changes the books or prod. "
    + "if it turns out to be a note with no ask, log it here and don't reply. "
    + 'replies start with "nako here:", one short sentence, more detail only if asked. '
    + "keep a log here of each comment and what you did. don't post to slack for these.",
    ...items,
    `(${marker})`,
  ].join("\n\n");
}

/** Looks the file up on Drive and adds it to the list with the given home thread. */
export async function watchFile(watched: CommentWatchStore, profileHome: string, input: string, home: string): Promise<WatchedFile> {
  const id = driveFileId(input);
  if (!id) throw new Error("That isn't a Google Drive link or file id");
  const backend = googleBackendFor(profileHome);
  if (!backend) throw new Error("No Google sign-in for Drive on this profile");
  const meta = await backend.getFileMeta(id);
  return watched.add({ id, name: meta.name || id, mime_type: meta.mimeType ?? "", home });
}
