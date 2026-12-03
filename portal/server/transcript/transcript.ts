/** hub.py's pure functions: how a stored chat becomes what the app draws, and the lines around it.
 * Each export names its Python original; the behavior, quirks included, is the same. */
import { MEDIA } from "./media.ts";
import { splitSignOff } from "./signoff.ts";
import {
  BOL, END, EOL, NOT_S, PyCrash, S, S_NO_NEWLINE, W, WORD_CLASS, get, inSet, isDict, item, mustStr, pyContains, pyLen, pyRstrip, pySlice, pySplit,
  pySplitlines, pyStr, pyStrip, pyUpper, squash, textOr, truthy, type Row,
} from "./py.ts";

export { splitSignOff };

/** Kinds of row a person wrote or should read; everything else is host traffic. */
export const PUBLISHED_KINDS = new Set<string | null>([null, "steer", "failed_turn"]);
/** What Nako answers to her own notice when she has nothing to say; the gateway sends nothing. */
export const SILENCE_MARKERS = new Set(["[SILENT]", "SILENT", "NO_REPLY", "NO REPLY"]);
export const ANSWERABLE = new Set<string | null>(["approval", "clarify", "secret"]);
export const PREVIEW_CHARS = 280;
export const PAGE_MESSAGES = 30;
/** What the app draws from a transcript row. */
export const SHOWN_FIELDS = ["role", "text", "row_id", "timestamp", "reasoning", "label", "post", "ended", "steered", "sender", "origin", "name", "context", "tool_call_id"] as const;

// The regexes, as Python reads them. `.match` ones are anchored with `^` (no `m` flag: the start only).
/** `^\[Cron delivery: ([^\]\n]+)\]?\n?` */
export const CRON_DELIVERY = /^\[Cron delivery: ([^\]\n]+)\]?\n?/u;
/** `^Gateway message origin \([^)\n]*\):\n\{[^\n]*\}\n(?:Do not guess[^\n]*\n)?\n*`, MULTILINE. */
export const STEER_ORIGIN = new RegExp(`${BOL}Gateway message origin \\([^)\\n]*\\):\\n\\{[^\\n]*\\}\\n(?:Do not guess[^\\n]*\\n)?\\n*`, "gu");
/** `^\[STILL IN PROGRESS\b[^\]]*\]\s*` (Python's `\b` is a Unicode word boundary). */
export const RESTATED = new RegExp(`^\\[STILL IN PROGRESS(?!${W})[^\\]]*\\]${S}*`, "u");
/** `^\[From another thread, not typed by the user: "([^"\n]*)" \(session ([\w.-]{1,120})\)\]\n+` */
export const FROM_THREAD = new RegExp(`^\\[From another thread, not typed by the user: "([^"\\n]*)" \\(session ([${WORD_CLASS}.\\-]{1,120})\\)\\]\\n+`, "u");
/** `^\[From another thread, not typed by the user: [^\]]*(?:\]\s*|$)` (used with `.sub`, so global). */
export const FROM_THREAD_PREVIEW = new RegExp(`^\\[From another thread, not typed by the user: [^\\]]*(?:\\]${S}*|${END})`, "gu");
/** `^[\w.-]{1,120}$` with `.match`: a trailing newline still passes, as in Python. */
export const SESSION_ID = new RegExp(`^[${WORD_CLASS}.\\-]{1,120}${END}`, "u");
/** `^[^\S\n]*SECRET:([A-Za-z_][A-Za-z0-9_]{0,63})[^\S\n]*$`, MULTILINE. */
export const SECRET_LINE = new RegExp(`${BOL}${S_NO_NEWLINE}*SECRET:([A-Za-z_][A-Za-z0-9_]{0,63})${S_NO_NEWLINE}*${EOL}`, "gu");
/** `^(\w+=\S*|cd\s|source\s|export\s|\.\s)` */
export const SETUP_STEP = new RegExp(`^(${W}+=${NOT_S}*|cd${S}|source${S}|export${S}|\\.${S})`, "u");

const role = (message: unknown) => get(message, "role");

/** process_label: what a background command runs, for a one-line list: its first step past the setup. */
export function processLabel(command: unknown) {
  const text = mustStr(command);
  const steps = text.split(/;|&&|\n/).map((s) => pyStrip(s)).filter(Boolean);
  const doing = steps.filter((s) => !SETUP_STEP.test(s));
  return squash((doing.length ? doing : steps.length ? steps : [text])[0]!);
}

/** page: a window of a transcript and the index it starts at (see hub.py). */
export function page(messages: unknown, { before = null, since = null, limit = PAGE_MESSAGES }: { before?: number | null; since?: number | null; limit?: number } = {}): [number, unknown[]] {
  if (!Array.isArray(messages)) throw new PyCrash("messages must be a list");
  const total = messages.length;
  if (since !== null) {
    const start = Math.min(Math.max(since, 0), total);
    return [start, messages.slice(start)];
  }
  const end = before === null ? total : Math.min(Math.max(before, 0), total);
  let start = end, seen = 0;
  while (start > 0 && seen < limit) {
    start -= 1;
    if (role(messages[start]) !== "tool") seen += 1;
  }
  return [start, messages.slice(start, end)];
}

/** for_app: a transcript row with only what the app draws. Tool calls show no time. */
export function forApp(message: unknown): Row {
  const out: Row = {};
  for (const key of SHOWN_FIELDS) {
    if (pyContains(message, key) && !(key === "timestamp" && role(message) === "tool")) out[key] = item(message, key);
  }
  return out;
}

const list = (messages: unknown) => {
  if (!Array.isArray(messages)) throw new PyCrash("messages must be a list");
  return messages;
};

export const isSilenceMarker = (text: unknown) => SILENCE_MARKERS.has(pySplit(pyUpper(textOr(text))).join(" "));

/** _without_quiet_replies: drop a bare silence marker Nako gave to her own notice. */
export function withoutQuietReplies(messages: unknown) {
  const out: unknown[] = [];
  let ownNotice = false;
  for (const message of list(messages)) {
    const r = role(message);
    if (r === "user") ownNotice = !inSet(get(message, "display_kind"), PUBLISHED_KINDS);
    else if (r === "assistant" && ownNotice && isSilenceMarker(get(message, "text"))) continue;
    out.push(message);
  }
  return out;
}

/** _is_shown */
export function isShown(message: unknown) {
  const r = role(message);
  if (r === "tool") return true;
  if (!inSet(r, new Set(["user", "assistant"]))) return false;
  if (!inSet(get(message, "display_kind"), PUBLISHED_KINDS)) return false;
  return pyStrip(textOr(get(message, "text"))) !== "" || role(message) === "assistant";
}

/** _request_view */
export function requestView(request: unknown) {
  return { id: item(request, "id"), method: item(request, "method"), params: item(request, "params"), answerable: inSet(item(request, "method"), ANSWERABLE) };
}

/** _without_sign_off */
export function withoutSignOff(message: unknown) {
  if (role(message) !== "assistant" || !truthy(get(message, "text"))) return message;
  return { ...(message as Row), text: splitSignOff((message as Row).text)[0] };
}

const HEADING = new RegExp(`^${S}*#{1,6}${S}+`, "u");
const MARKS = /[`*_>|]+/gu;
const BEFORE_PUNCT = new RegExp(`${S}+([,.;:)])`, "gu");
const LINK = /\[([^\]]*)\]\([^)]*\)/gu;
/** _preview: the start of a reply as one plain line for a notification: no MEDIA tags or markdown marks. */
export function preview(text: unknown, limit: number = PREVIEW_CHARS) {
  const clean = splitSignOff(text)[0];
  // A shared secret reads as its name, kept whole past the markdown cleanup below (STRIPE_KEY).
  const shared = Array.from(clean.matchAll(SECRET_LINE), (m) => m[1]!);
  const marked = clean.replace(MEDIA, "").replace(SECRET_LINE, "\0");
  // Heading marks only at the start of a line: a `#` mid-line is a PR or issue number (web#12).
  const lines = pySplitlines(marked).map((line) => line.replace(HEADING, ""));
  let plain = lines.join(" ").replace(MARKS, "");
  for (const name of shared) plain = plain.replace("\0", () => name);
  plain = plain.replace(BEFORE_PUNCT, "$1");
  plain = plain.replace(LINK, "$1");
  plain = squash(plain);
  return pyLen(plain) <= limit ? plain : `${pyRstrip(pySlice(plain, 0, limit - 1))}…`;
}

/** _without_steer_origin */
export function withoutSteerOrigin(message: unknown) {
  if (role(message) !== "user" || !truthy(get(message, "text"))) return message;
  let row = message as Row;
  if (get(row, "display_kind") === "steer") row = { ...row, steered: true };
  const raw = mustStr(row.text);
  let notes = 0;
  const text = raw.replace(STEER_ORIGIN, () => {
    notes++;
    return "";
  });
  return notes ? { ...row, text: pyStrip(text) } : row;
}

/** _without_restated: drop Hermes's mid-turn restatement of a request after a compaction. */
export function withoutRestated(messages: unknown) {
  const out: unknown[] = [];
  for (let message of list(messages)) {
    const match = role(message) === "user" ? RESTATED.exec(textOr(get(message, "text"))) : null;
    if (match) {
      const row = message as Row;
      message = fromThread({ ...row, text: pyStrip(mustStr(row.text).slice(match[0].length)) });
      const text = (message as Row).text;
      const sent = out.findLast((m) => role(m) === "user");
      if (sent !== undefined && pyStrip(textOr(get(sent, "text"))) === text) continue;
    }
    out.push(message);
  }
  return out;
}

/** _mark_turn_ends: mark each reply that ended its turn. */
export function markTurnEnds(messages: unknown) {
  const out: unknown[] = [];
  let clear = true;
  for (let message of list(messages).toReversed()) {
    const r = role(message);
    const text = pyStrip(textOr(get(message, "text")));
    if (r === "assistant" && text && clear) message = { ...(message as Row), ended: true };
    if (r === "user") clear = true;
    else if (r === "tool" || text) clear = false;
    out.push(message);
  }
  return out.reverse();
}

/** _mark_posts: in a chat posts land in, Nako's messages that no prompt asked for are posts. */
export function markPosts(messages: unknown, inTurn = false) {
  const rows = list(messages);
  const out: unknown[] = [];
  rows.forEach((original, i) => {
    let message = original;
    const r = role(message);
    if (r === "user") inTurn = true;
    else if (r === "assistant") {
      if (!inTurn && pyStrip(textOr(get(message, "text")))) message = { ...(message as Row), post: true };
      const following = i + 1 < rows.length ? rows[i + 1] : null;
      if (following === null || role(following) !== "tool") inTurn = false;
    }
    out.push(message);
  });
  return out;
}

/** _progress_view. Keep the live progress in Maps: a plain object puts integer-like ids first,
 * where Python's dict keeps the order they came in. */
export function progressView(progress: unknown) {
  const values = (value: unknown) => {
    if (value instanceof Map) return [...value.values()];
    if (!isDict(value)) throw new PyCrash("not a dict");
    return Object.values(value);
  };
  return { messages: values(item(progress, "messages")), tools: values(item(progress, "tools")) };
}

/** _as_notification: a cron post reads as Nako's message under its job's name. */
export function asNotification(message: unknown) {
  const match = role(message) === "user" ? CRON_DELIVERY.exec(textOr(get(message, "text"))) : null;
  if (!match) return message;
  const row = message as Row;
  return { ...row, role: "assistant", label: pyStrip(match[1]!), text: pyStrip(mustStr(row.text).slice(match[0].length)) };
}

/** from_thread_line: the line a message from another thread starts with. */
export function fromThreadLine(session: unknown, title: unknown) {
  const name = pySlice(squash(truthy(title) ? pyStr(title) : "").replaceAll('"', "'"), 0, 80) || "untitled";
  return `[From another thread, not typed by the user: "${name}" (session ${pyStr(session)})]\n\n`;
}

/** _from_thread: a message another thread sent, with its sender line lifted into `sender`. */
export function fromThread(message: unknown) {
  const match = role(message) === "user" ? FROM_THREAD.exec(textOr(get(message, "text"))) : null;
  if (!match) return message;
  const row = message as Row;
  return { ...row, text: pyStrip(mustStr(row.text).slice(match[0].length)), sender: { session: match[2], title: match[1] } };
}

/** Hub.open's message steps, in its order: what a stored chat's rows become before paging.
 * `posts`: the chat is one posts land in (the Notifications chat). `results`: keep tool results. */
export function openedMessages(messages: unknown, { posts = false, results = false }: { posts?: boolean; results?: boolean } = {}) {
  let rows = list(messages);
  if (!results) {
    rows = rows.map((m) => {
      if (!pyContains(m, "result")) return m;
      const { result: _, ...rest } = m as Row;
      return rest;
    });
  }
  if (posts) rows = markPosts(rows);
  rows = markTurnEnds(withoutQuietReplies(rows));
  return withoutRestated(rows.filter(isShown).map((m) => withoutSignOff(asNotification(fromThread(withoutSteerOrigin(m))))));
}
