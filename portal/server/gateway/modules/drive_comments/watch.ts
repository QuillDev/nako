/**
 * Polls comments on the files Nako watches and hands new asks to each file's home thread. Comment ids count as
 * seen only once the message is saved for delivery.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DOC_MIME, type DriveComment, type DriveCommentReply, type DriveFileMeta, type ModuleActions, SHEET_MIME, SLIDES_MIME } from "../api.ts";

const JUDGE_PROMPT = [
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

export type CommentBackend = {
  getFileMeta(fileId: string): Promise<DriveFileMeta>;
  listComments(fileId: string): Promise<DriveComment[]>;
  accountEmail(): Promise<string>;
};

/** Reads a profile's Drive, or null when it isn't signed in. */
export type CommentSource = (profileHome: string) => CommentBackend | null;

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

/** One queue per profile for changes to the watched list, shared by every store object in this process. */
const listWrites = new Map<string, Promise<unknown>>();

/** The watched-files list and each file's seen ids and Nako replies. */
export class WatchedFiles {
  readonly #ctx: Pick<ModuleActions, "profile" | "store">;

  constructor(ctx: Pick<ModuleActions, "profile" | "store">) {
    this.#ctx = ctx;
  }

  async #checkOf(id: string) {
    return CheckSchema.parse((await this.#ctx.store.get(`check:${id}`)) ?? { checked_at: null, error: null });
  }

  async list(): Promise<WatchedFile[]> {
    const rows = await this.#rows();
    const checks = await Promise.all(rows.map((row) => this.#checkOf(row.id)));
    return rows.map((row, i) => Object.assign(row, checks[i]!, { url: fileUrl(row.id, row.mime_type) }));
  }

  async #rows() {
    return z.array(WatchedFileSchema).parse((await this.#ctx.store.get("files")) ?? []);
  }

  async #save(rows: z.infer<typeof WatchedFileSchema>[]) {
    await this.#ctx.store.set("files", rows);
  }

  /** Runs a read-change-write of the list after every earlier one, so two changes at once can't undo each other. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = (listWrites.get(this.#ctx.profile) ?? Promise.resolve()).catch(() => undefined).then(work);
    listWrites.set(this.#ctx.profile, run);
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
    return { ...row, ...(await this.#checkOf(row.id)), url: fileUrl(row.id, row.mime_type) };
  }

  async remove(id: string): Promise<boolean> {
    const removed = await this.#serial(async () => {
      const rows = await this.#rows();
      if (!rows.some((r) => r.id === id)) return false;
      await this.#save(rows.filter((r) => r.id !== id));
      return true;
    });
    // A file added again later starts over: what came in meanwhile isn't sent.
    if (removed) for (const part of ["seen", "posted", "check"]) await this.#ctx.store.delete(`${part}:${id}`);
    return removed;
  }

  /** Records a check in the file's own row, so a check never rewrites the list someone may be editing. */
  async checked(id: string, error: string | null) {
    await this.#ctx.store.set(`check:${id}`, { checked_at: Date.now() / 1000, error });
  }

  /** Comment and reply ids already handled; null before the file's first check. */
  async seen(id: string): Promise<Set<string> | null> {
    const ids = await this.#ctx.store.get<string[]>(`seen:${id}`);
    return ids ? new Set(ids) : null;
  }

  async markSeen(id: string, ids: Iterable<string>) {
    const next = new Set([...((await this.seen(id)) ?? []), ...ids]);
    await this.#ctx.store.set(`seen:${id}`, [...next].toSorted());
  }

  /** Nako's replies on a file, reply id to text; null before the file's first check. */
  async posted(id: string): Promise<Record<string, string> | null> {
    return this.#ctx.store.get(`posted:${id}`);
  }

  async setPosted(id: string, replies: Record<string, string>) {
    await this.#ctx.store.set(`posted:${id}`, replies);
  }
}

type Candidate = { comment: DriveComment; reply: DriveCommentReply | null; text: string; thread: string; inThread: boolean };

function author(item: DriveCommentReply) {
  return item.author?.displayName ?? "someone";
}

function madeSinceWatched(file: WatchedFile, item: DriveCommentReply): boolean {
  return Date.parse(item.createdTime ?? "") / 1000 >= file.added_at;
}

/** Serialize the poller and event listener. An event may arrive after the current read took its snapshot. */
const passes = new Map<string, Promise<void>>();

export function checkFiles(ctx: ModuleActions, source: CommentSource, fileId?: string): Promise<void> {
  const previous = passes.get(ctx.profile) ?? Promise.resolve();
  const pass = previous.catch(() => undefined).then(() => checkAll(ctx, source, fileId)).finally(() => {
    if (passes.get(ctx.profile) === pass) passes.delete(ctx.profile);
  });
  passes.set(ctx.profile, pass);
  return pass;
}

async function checkAll(ctx: ModuleActions, source: CommentSource, fileId?: string): Promise<void> {
  const watched = new WatchedFiles(ctx);
  let backend: CommentBackend | null | undefined;
  for (const file of await watched.list()) {
    if (fileId && file.id !== fileId) continue;
    try {
      backend ??= source(ctx.profileHome);
      if (!backend) throw new Error("No Google sign-in for Drive on this profile");
      await checkFile(ctx, watched, backend, file);
      await watched.checked(file.id, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`comment watch: ${file.name} failed:`, message);
      await watched.checked(file.id, message.slice(0, 500)).catch((e: unknown) => console.error("comment watch: couldn't save the error", e));
      if (fileId) throw error;
    }
  }
}

async function checkFile(ctx: ModuleActions, watched: WatchedFiles, backend: CommentBackend, file: WatchedFile) {
  const comments = await backend.listComments(file.id);
  await pingReplies(ctx, watched, file, comments);

  let seen = await watched.seen(file.id);
  if (!seen) {
    // A file's first check takes stock: comments made before it was watched aren't sent.
    const items = comments.flatMap((c) => [c, ...(c.replies ?? [])]);
    seen = new Set(items.filter((item) => !madeSinceWatched(file, item)).map((item) => item.id));
    await watched.markSeen(file.id, seen);
  }
  const { fresh, candidates } = collect(comments, seen);
  if (fresh.length === 0) return;
  const items = await judged(ctx, file, candidates, candidates.length > 0 ? await backend.accountEmail() : "");
  if (items.length > 0) {
    const key = createHash("sha256").update(`${file.id}\n${fresh.join("\n")}`).digest("hex");
    await ctx.sendToThread(file.home, brief(file, items), key);
  }
  await watched.markSeen(file.id, fresh);
}

/** The brief line for each candidate the judge says Nako should act on; every verdict goes to the judge log. */
async function judged(ctx: ModuleActions, file: WatchedFile, candidates: Candidate[], email: string): Promise<string[]> {
  const items: string[] = [];
  for (const c of candidates) {
    const verdict = mentionsNako(c.text, email) || c.inThread
      ? (await ctx.judge({ session: file.home, instructions: JUDGE_PROMPT, text: `[comment thread so far]\n${c.thread || "(none)"}\n\n[new text]\n${c.text}` })) ?? { respond: true, reason: "judge couldn't decide" }
      : { respond: false, reason: "no nako mention and not a thread nako is in" };
    log(ctx.profileHome, { file: file.name, comment: c.comment.id, reply: c.reply?.id ?? null, who: author(c.reply ?? c.comment), text: c.text.slice(0, 300), verdict: verdict.respond ? "RESPOND" : "SKIP", why: verdict.reason });
    if (!verdict.respond) continue;
    items.push(c.reply
      ? `new reply ${c.reply.id} on comment ${c.comment.id} by ${author(c.reply)} at ${c.reply.createdTime}: ${c.text}\n  (thread so far: ${c.thread.slice(0, 600)})\n  (judge: ${verdict.reason})`
      : `new comment ${c.comment.id} by ${author(c.comment)} at ${c.comment.createdTime}: ${c.text}\n  (judge: ${verdict.reason})`);
  }
  return items;
}

/** Pings the inbox for each Nako reply that is new or edited since the last check; the first check skips ones made before the file was watched. */
async function pingReplies(ctx: ModuleActions, watched: WatchedFiles, file: WatchedFile, comments: DriveComment[]) {
  const before = await watched.posted(file.id);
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
  await watched.setPosted(file.id, now);
  for (const { id, text, ping } of pings) {
    await ctx.notify(ping);
    now[id] = text;
    await watched.setPosted(file.id, now);
  }
}

function log(profileHome: string, entry: Record<string, unknown>) {
  const path = join(profileHome, "logs", "comment-watch.log");
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch (error) {
    console.error("comment watch: couldn't write the judge log", error);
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

function brief(file: WatchedFile, items: string[]): string {
  return [
    `new comment activity on ${file.name} (${file.url}). you are this file's one home thread. `
    + "a judge already checked each item below names nako (or follows up in a thread nako is in) and asks for something. do it or answer it, then reply with what you did. "
    + "don't reply asking permission for file changes. only ask back if it's truly ambiguous, and ask the profile owner here (not in the comment) before anything that changes the books or prod. "
    + "if it turns out to be a note with no ask, log it here and don't reply. "
    + "for a clear request that will take time, first leave one short reply saying what you're checking, unless already acknowledged. for a quick answer just reply once. "
    + 'replies start with "nako here:", one short sentence, more detail only if asked. '
    + "keep a log here of each comment and what you did. don't post to slack for these.",
    ...items,
  ].join("\n\n");
}

/** Looks the file up on Drive and adds it to the list with the given home thread. */
export async function watchFile(ctx: ModuleActions, source: CommentSource, input: string, home: string): Promise<WatchedFile> {
  const id = driveFileId(input);
  if (!id) throw new Error("That isn't a Google Drive link or file id");
  const backend = source(ctx.profileHome);
  if (!backend) throw new Error("No Google sign-in for Drive on this profile");
  const meta = await backend.getFileMeta(id);
  return new WatchedFiles(ctx).add({ id, name: meta.name || id, mime_type: meta.mimeType ?? "", home });
}
