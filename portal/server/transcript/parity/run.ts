/** The Bun half of the parity check: runs the same cases as driver.py through the port and prints
 * each result the way driver.py does (Python's json.dumps text), so the two compare as strings. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { relative } from "node:path";
import { Attachments, MAX_FILE, MAX_FILES, decodeAttachment, readAttachment, validPath } from "../attachments.ts";
import { EXTS, IMAGE_EXTS, isImage, mediaPaths, shownFiles, userImagePaths, MEDIA, USER_IMAGE } from "../media.ts";
import { PyCrash, PyFloat, PyLibraryValueError, PyOSError, PyValueError, compareStr, isDict, pyCasefold, pyJsonDumps, pyLen, pyLower, pySplit, pySplitlines, pyStrip, pyUpper } from "../py.ts";
import { PAGE_LIMIT, copyableText, searchSessions } from "../search.ts";
import { SIGN_OFF_OPEN, SIGN_OFF_TAG, splitSignOff, withoutSignOffForOverview, withoutSignOffForSpeech } from "../signoff.ts";
import * as hub from "../transcript.ts";
import { UNICODE_VERSION } from "../unicode-tables.ts";

export type Call = { fn: string; args?: unknown[]; kwargs?: Record<string, unknown>; home?: string };
export type Case = Call | { name?: string; scenario: { root: string; fixture: unknown[]; steps: Call[] } };

const REGEXES: Record<string, RegExp> = {
  CRON_DELIVERY: hub.CRON_DELIVERY,
  STEER_ORIGIN: hub.STEER_ORIGIN,
  RESTATED: hub.RESTATED,
  FROM_THREAD: hub.FROM_THREAD,
  FROM_THREAD_PREVIEW: hub.FROM_THREAD_PREVIEW,
  SESSION_ID: hub.SESSION_ID,
  SECRET_LINE: hub.SECRET_LINE,
  SETUP_STEP: hub.SETUP_STEP,
  SIGN_OFF_TAG,
  SIGN_OFF_OPEN,
  MEDIA,
  USER_IMAGE,
};
const groups = (m: RegExpExecArray | RegExpMatchArray) => Array.from(m, (g) => g ?? null);
function regex(name: string, mode: string, text: string) {
  const re = REGEXES[name]!;
  const flags = re.flags.replace("g", "");
  if (mode === "match") {
    const m = new RegExp(re.source, `${flags}y`).exec(text);
    return m === null ? null : groups(m);
  }
  if (mode === "finditer") return Array.from(text.matchAll(new RegExp(re.source, `${flags}g`)), groups);
  return text.replace(new RegExp(re.source, `${flags}g`), "<X>");
}

let attachments: Attachments | null = null;
const box = () => {
  if (!attachments) throw new PyCrash("no Attachments");
  return attachments;
};
type Fn = (args: unknown[], kwargs: Record<string, unknown>, call: Call) => unknown;
const one = (f: (x: never) => unknown): Fn => (args) => f(args[0] as never);
const str = (x: unknown) => {
  if (typeof x !== "string") throw new PyCrash("not str");
  return x;
};
const window = (kw: Record<string, unknown>) => ({ before: (kw.before ?? null) as number | null, since: (kw.since ?? null) as number | null, limit: (kw.limit ?? hub.PAGE_MESSAGES) as number });

const FUNCTIONS: Record<string, Fn> = {
  unicode_version: () => UNICODE_VERSION,
  constants: () => ({
    "attachments.MAX_FILE": MAX_FILE,
    "attachments.MAX_FILES": MAX_FILES,
    "media.EXTS": EXTS,
    "media.IMAGE_EXTS": [...IMAGE_EXTS].sort(compareStr),
    "search._PAGE_LIMIT": PAGE_LIMIT,
    "hub.PREVIEW_CHARS": hub.PREVIEW_CHARS,
    "hub.PAGE_MESSAGES": hub.PAGE_MESSAGES,
    "hub.SHOWN_FIELDS": [...hub.SHOWN_FIELDS],
    "hub.SILENCE_MARKERS": [...hub.SILENCE_MARKERS].sort(compareStr),
    "hub.ANSWERABLE": [...hub.ANSWERABLE].sort((a, b) => compareStr(a ?? "", b ?? "")),
  }),
  regex: (a) => regex(str(a[0]), str(a[1]), str(a[2])),
  "str.lower": (a) => pyLower(str(a[0])),
  "str.upper": (a) => pyUpper(str(a[0])),
  "str.casefold": (a) => pyCasefold(str(a[0])),
  "str.split": (a) => pySplit(str(a[0])),
  "str.strip": (a) => pyStrip(str(a[0]), (a[1] ?? undefined) as string | undefined),
  "str.splitlines": (a) => pySplitlines(str(a[0])),
  len: (a) => pyLen(str(a[0])),
  "hub.process_label": one(hub.processLabel),
  "hub.page": (a, kw) => hub.page(a[0], window(kw)),
  "hub.for_app": one(hub.forApp),
  "hub.without_quiet_replies": one(hub.withoutQuietReplies),
  "hub.is_shown": one(hub.isShown),
  "hub.request_view": one(hub.requestView),
  "hub.split_sign_off": one(splitSignOff),
  "hub.without_sign_off": one(hub.withoutSignOff),
  "hub.preview": (a, kw) => hub.preview(a[0], (a[1] ?? kw.limit ?? hub.PREVIEW_CHARS) as number),
  "hub.without_steer_origin": one(hub.withoutSteerOrigin),
  "hub.without_restated": one(hub.withoutRestated),
  "hub.mark_turn_ends": one(hub.markTurnEnds),
  "hub.mark_posts": one(hub.markPosts),
  "hub.progress_view": one(hub.progressView),
  "hub.as_notification": one(hub.asNotification),
  "hub.from_thread_line": (a) => hub.fromThreadLine(a[0], a[1]),
  "hub.from_thread": one(hub.fromThread),
  "hub.shown_messages": (a) => hub.openedMessages(a[0], { posts: a[1] === true, results: a[2] === true }),
  "hub.app_page": (a, kw) => {
    const [start, shown] = hub.page(hub.openedMessages(a[0], { posts: a[1] === true || kw.posts === true }), window(kw));
    return [start, shown.map(hub.forApp)];
  },
  "hub.from_thread_preview": (a) => str(a[0]).replace(hub.FROM_THREAD_PREVIEW, ""),
  "voice.sign_off": (a) => withoutSignOffForSpeech(str(a[0])),
  "overview.sign_off": (a) => withoutSignOffForOverview(str(a[0])),
  "media.media_paths": one(mediaPaths),
  "media.user_image_paths": one(userImagePaths),
  "media.is_image": one(isImage),
  "media.shown_files": one(shownFiles),
  "search.copyable_text": one(copyableText),
  "search.search_sessions": (a) => searchSessions(str(a[0]), str(a[1])),
  "attachments.valid_path": one(validPath),
  "attachments.decode_attachment": one(decodeAttachment),
  "attachments.read_attachment": (a, _kw, call) => readAttachment(a[0], { home: call.home! }),
  "attachments.read_attachment_digest": (a, _kw, call) => {
    const read = readAttachment(a[0], { home: call.home! });
    return [read.path, read.data.length, createHash("sha256").update(read.data).digest("hex")];
  },
  "attachments.decode_attachment_digest": (a) => {
    const [path, data] = decodeAttachment(a[0]);
    return [path, data.length, createHash("sha256").update(data).digest("hex")];
  },
  Attachments: (a) => {
    attachments = new Attachments(str(a[0]), () => "0123456789abcdef");
    return null;
  },
  "Attachments.view": (a) => box().view(a[0]),
  "Attachments.sessions": () => box().sessions(),
  "Attachments.save": (a, kw) => box().save(a[0], (a[1] ?? kw.opened ?? null) as Record<string, unknown> | null, a[2] ?? kw.item ?? null),
  "Attachments.file": (a) => box().file(a[0], a[1]),
  "Attachments.delivered": (a) => box().delivered(a[0]),
};

/** driver.py's norm(): sets become sorted lists, bytes `{"bytes": hex}`, Maps plain dicts. */
function norm(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof PyFloat) return value;
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString("hex") };
  if (value instanceof Set) return [...value].map(norm).sort((a, b) => compareStr(String(a), String(b)));
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, norm(v)]));
  if (Array.isArray(value)) return value.map(norm);
  if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, norm(v)]));
  return value;
}

export function call(c: Call): unknown {
  try {
    return { ok: norm(FUNCTIONS[c.fn]!(c.args ?? [], c.kwargs ?? {}, c)) };
  } catch (error) {
    if (error instanceof PyOSError) return { error: "OSError", errno: error.errno };
    if (error instanceof PyLibraryValueError) return { error: "ValueError", library: true };
    if (error instanceof PyValueError) return { error: "ValueError", message: error.message };
    if (error instanceof PyCrash) return { error: "crash" };
    // Anything else is a bug in the port: it shows as a mismatch with its message.
    return { error: "bun", message: String(error) };
  }
}

/** driver.py's snapshot(): what's on disk under a scenario's root after its steps. */
function snapshot(root: string) {
  const out: unknown[][] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = `${dir}/${name}`;
      const info = lstatSync(path);
      const rel = relative(root, path);
      if (info.isSymbolicLink()) out.push([rel, "link", readlinkSync(path)]);
      else if (info.isDirectory()) {
        out.push([rel, "dir", info.mode & 0o777]);
        walk(path);
      } else if (info.isFile()) {
        const data = info.size > 1 << 20 || !(info.mode & 0o400) ? Buffer.alloc(0) : readFileSync(path);
        out.push([rel, "file", info.mode & 0o777, info.size, data.toString("hex")]);
      } else out.push([rel, "other"]);
    }
  };
  walk(root);
  return out.sort((a, b) => compareStr(a[0] as string, b[0] as string));
}

/** One result line per case, as driver.py prints them. */
export function runCases(cases: Case[]) {
  process.umask(0o022);
  return cases.map((c) => {
    if ("scenario" in c) {
      attachments = null;
      const steps = c.scenario.steps.map(call);
      return pyJsonDumps({ steps, disk: snapshot(c.scenario.root) });
    }
    return pyJsonDumps(call(c));
  });
}
