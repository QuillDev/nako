/**
 * The public chat routes, answering as server.py does: the chat list and one chat's transcript
 * page. Each takes the hub (hub/api.ts), the store and, for grouped chats, the group inspector.
 */
import { readFileSync, statSync } from "node:fs";
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { SqliteError } from "../overview/db.ts";
import { STATUS_IDLE, STATUS_NEEDS_YOU, STATUS_WORKING, type InspectOptions, type Thread } from "../overview/overview.ts";
import { PyValueError } from "../pyjson.ts";
import { httpError, json, readJson, requireLogin, urlsplit, type Handler, type Origin } from "../reply.ts";
import { fileResponse, splitext } from "./static.ts";
import mimetypes from "./mimetypes.json";
import { PyFloat, isDict, pyEq, pyGet, pySlice, pyStr, pyStrip, pyTruthy, type Dict } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { shownFiles } from "../transcript/media.ts";
import { PyLibraryValueError, WORD_CLASS, pyIntText, pySplit } from "../transcript/py.ts";
import { DIGITS } from "../transcript/unicode-tables.ts";
import { SESSION_ID, forApp, page } from "../transcript/transcript.ts";
import type { Hub } from "../hub/api.ts";

/** The hub as these routes use it. */
export type SessionsHub = Pick<Hub, "connected" | "inboxes" | "requests" | "status" | "running"> & {
  sessions(): Promise<Record<string, unknown>[]>;
  archived(): Promise<unknown>;
  open(session: string): Promise<unknown>;
  openPage?(session: string, before: number | null, since: number | null): Promise<Record<string, unknown>>;
};
/** `group_overview.GroupInspector`, or null where server.py has none. */
export type Inspector = { readonly available: boolean; inspectChats(chats: unknown[], options: InspectOptions): Map<unknown, Thread> };
export type SessionsOptions = { inspector?: Inspector | null; clock?: () => number };

/** How long the files a transcript shows are remembered before it's read again (SHOWN_FILES_TTL). */
export const SHOWN_FILES_TTL = 30;
const INT_MAX_DIGITS = 4300;

// str.isdigit(): every decimal digit, plus the digits that aren't decimal (superscripts, circled numbers...).
const OTHER_DIGITS = "b2-b3 b9-b9 1369-1371 19da-19da 2070-2070 2074-2079 2080-2089 2460-2468 2474-247c 2488-2490 24ea-24ea 24f5-24fd 24ff-24ff 2776-277e 2780-2788 278a-2792 10a40-10a43 10e60-10e68 11052-1105a 1f100-1f10a"
  .split(" ").map((range) => range.split("-").map((hex) => parseInt(hex, 16)) as [number, number]);
const DECIMAL = new Set(DIGITS.map(([point]) => point));
const isDigit = (point: number) => DECIMAL.has(point) || OTHER_DIGITS.some(([low, high]) => point >= low && point <= high);

/** `_index`: a transcript position from the query, as `int(raw)` after `raw.isdigit()`. */
function index(raw: string) {
  const points = Array.from(raw);
  if (!points.length || !points.every((ch) => isDigit(ch.codePointAt(0)!))) throw new PyValueError("bad transcript position");
  // int() refuses a superscript or circled digit; past 4300 digits it refuses the length first.
  if (points.length > INT_MAX_DIGITS && points.every((ch) => DECIMAL.has(ch.codePointAt(0)!))) {
    throw new PyValueError(`Exceeds the limit (${INT_MAX_DIGITS} digits) for integer string conversion: value has ${points.length} digits; use sys.set_int_max_str_digits() to increase the limit`);
  }
  try {
    return pyIntText(raw);
  } catch (error) {
    if (error instanceof PyLibraryValueError) throw new PyValueError(error.message);
    throw error;
  }
}

const numeric = (value: unknown) => (value instanceof PyFloat ? value.value : Number(value));

/**
 * The files each chat's transcript shows (`Portal.shown`): `/api/file` serves only those. Opening a
 * chat refreshes its entry; an entry lives SHOWN_FILES_TTL seconds.
 */
export class ShownFiles {
  readonly #shown = new Map<string, [number, Set<string>]>();
  constructor(private readonly clock: () => number) {}

  /** `_remember_shown` */
  remember(session: string, messages: unknown) {
    const now = this.clock();
    const files = shownFiles(messages);
    for (const [key, [until]] of [...this.#shown]) if (until < now) this.#shown.delete(key);
    this.#shown.set(session, [now + SHOWN_FILES_TTL, files]);
    return files;
  }

  /** `_shown_files`: the remembered files while they last and hold `wanted`; else the transcript read again. */
  async files(session: string, wanted: string, read: () => Promise<unknown>) {
    const [expires, files] = this.#shown.get(session) ?? [0, new Set<string>()];
    if (expires >= this.clock() && files.has(wanted)) return files;
    return this.remember(session, await read());
  }

  /** `shown.clear()`: a profile or backend switch forgets every chat's files. */
  clear() {
    this.#shown.clear();
  }
}

export function sessionsRoutes(store: Store, origin: Origin, hub: SessionsHub, shown: ShownFiles, { inspector = null }: SessionsOptions = {}): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  /** `_hub`: the hub while a gateway is connected. */
  function online() {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub;
  }

  const requestSessions = () => new Set([...hub.requests.values()].map((r) => r.session).filter(Boolean));

  /** `_fallback_status` */
  function fallbackStatus(id: string, explicit: unknown) {
    if (requestSessions().has(id) || hub.status.get(id) === "needs you") return STATUS_NEEDS_YOU;
    if (hub.running.has(id) || hub.status.get(id) === "working") return STATUS_WORKING;
    if (explicit) return explicit;
    return STATUS_IDLE;
  }

  /** `_inspect_chats`: a read the inspector can't make (an sqlite3 error) is no information. */
  function inspect(chats: Set<unknown>) {
    if (!chats.size || inspector === null || !inspector.available) return new Map<unknown, Thread>();
    try {
      return inspector.inspectChats([...chats], { hub_status: new Map(hub.status), request_sessions: [...requestSessions()], thread_meta: store.threadMetaMap() });
    } catch (error) {
      if (error instanceof SqliteError) return new Map<unknown, Thread>();
      throw error;
    }
  }

  return {
    "GET /api/sessions": async (request) => {
      signedIn(request);
      const live = online();
      if (new URL(request.url).searchParams.get("archived") === "only") return json(await live.archived());
      const rows = await live.sessions();
      const member = store.chatGroups();
      const grouped = new Set(rows.map((row) => row.chat).filter((chat) => member.has(chat as string)));
      const inspected = grouped.size ? inspect(grouped) : new Map<unknown, Thread>();
      const threadMeta = grouped.size ? store.threadMetaMap() : new Map();
      for (const row of rows) {
        const chat = row.chat as string;
        delete row.chat;
        row.group = member.get(chat) ?? null;
        if (row.group) {
          const info = inspected.get(row.id);
          row.group_status = info ? info.status : fallbackStatus(row.id as string, threadMeta.get(chat)?.task_state);
        }
        // A post nobody has opened the chat for since: the sidebar marks it.
        row.unread = row.notifications && numeric(row.message_count) > numeric(store.meta(`seen:${row.id}`, 0));
      }
      return json(rows);
    },
    "GET /api/sessions/{session}": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
      const query = new URL(request.url).searchParams;
      const byRow = query.get("paging") === "row";
      const position = (key: string) => query.has(key) ? Math.min(Number.MAX_SAFE_INTEGER, index(query.get(key)!)) : null;
      const before = byRow ? position("before") : null, since = byRow ? position("since") : null;
      let paged: Record<string, unknown> | undefined;
      if (byRow && hub.connected && hub.openPage) {
        try { paged = await hub.openPage(session, before, since); }
        catch (error) {
          if (!(error instanceof PyValueError && error.message === "no such call: thread_page")) throw error;
        }
      }
      const opened = paged ?? (await hub.open(session)) as Record<string, unknown>;
      shown.remember(session, opened.messages);
      // Only the Notifications chat keeps a read mark, so other chats skip relisting every chat.
      if (hub.connected && (hub.inboxes === null || hub.inboxes.has(session))) {
        const listed = (await hub.sessions()).find((row) => row.id === session);
        if (listed && listed.notifications) store.setMeta(`seen:${session}`, listed.message_count);
      }
      if (paged) return json(paged);
      const window: { before?: number; since?: number } = {};
      for (const key of ["before", "since"] as const) {
        const raw = query.get(key);
        if (raw !== null) window[key] = index(raw);
      }
      const messages = opened.messages as Record<string, unknown>[];
      if (byRow) {
        const at = (id: number) => {
          if (!id) return 0;
          const i = messages.findIndex(m => m.role !== "tool" && Number(m.row_id) >= id);
          return i === -1 ? messages.length : i;
        };
        if (before !== null) window.before = at(before);
        if (since !== null) window.since = at(since);
      }
      const [start, rows] = page(messages, window);
      if (byRow) opened.cursor = start ? Number(messages[start]?.row_id ?? since ?? 0) : 0;
      opened.messages = rows.map(forApp);
      opened.start = start;
      return json(opened);
    },
  };
}

/** The hub as the chat edit routes use it (hub/api.ts names). */
export type WritesHub = Pick<Hub, "connected" | "running" | "backend"> & {
  sessionModel(session: string): Promise<unknown>;
  setSessionModel(session: string, body: unknown): Promise<unknown>;
  processes(session: string): Promise<unknown>;
  processLog(session: string, procId: string, lines: number): Promise<unknown>;
  command(session: string, text: string): Promise<unknown>;
  interrupt(session: string): Promise<unknown>;
  archive(session: string, archived: boolean): Promise<unknown>;
  pin(session: string, pinned: boolean): Promise<unknown>;
  rename(session: string, title: string): Promise<unknown>;
  answer(requestId: string, result: unknown): Promise<unknown>;
};
/** `prs.PRService` as the chat routes use it, or null when PR tracking is off (no `gh`). */
export type SessionPrs = { forSession(session: string, opts: { refresh: boolean; passive: boolean }): Promise<unknown> };

const PROCESS_ID = /^proc_[0-9a-f]{1,32}$/;
const TITLE_MAX = 200;
const truthyFlag = (raw: string | null) => raw === "1" || raw === "true" || raw === "yes";

/** `body.get(...)` on JSON that isn't an object is an AttributeError in Python: a 500. */
function object(body: unknown): Dict {
  if (!isDict(body)) throw new TypeError("body is not an object");
  return body;
}

/** `isinstance(row, int) and not isinstance(row, bool)` */
const isInt = (value: unknown) => typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));

/**
 * The chat edits and per-chat reads, as server.py answers them: model, stop, /command, background
 * processes, archive, pin, title, votes, PRs, and answering a request Nako asked.
 */
export function sessionWriteRoutes(store: Store, origin: Origin, hub: WritesHub, { prs = null }: { prs?: SessionPrs | null } = {}): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  /** `_target(_session(request))`: the id checked first, then the gateway. */
  function target(params: Record<string, string>) {
    const session = params.session!;
    if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
    if (!hub.connected) throw new LinkConnectionError("offline");
    return session;
  }
  /** `hub.session_model`, a ValueError being a plain 404. */
  async function sessionModel(session: string) {
    try {
      return await hub.sessionModel(session);
    } catch (error) {
      if (error instanceof PyValueError) throw httpError(404);
      throw error;
    }
  }
  /** `_votes`: a backend call once the gateway is there. */
  function votes(method: string, ...args: unknown[]) {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub.backend(method as never, ...args);
  }

  return {
    "GET /api/sessions/{session}/model": async (request, params) => {
      signedIn(request);
      return json(await sessionModel(target(params)));
    },
    "POST /api/sessions/{session}/model": async (request, params) => {
      signedIn(request);
      const session = target(params);
      await sessionModel(session);
      if (hub.running.has(session)) throw httpError(409, "Wait for this turn to finish");
      try {
        return json(await hub.setSessionModel(session, await readJson(request, true)));
      } catch (error) {
        if (error instanceof PyValueError) throw httpError(400, error.message);
        throw error;
      }
    },
    "GET /api/sessions/{session}/processes": async (request, params) => {
      signedIn(request);
      return json(await hub.processes(target(params)));
    },
    "GET /api/sessions/{session}/processes/{process}/log": async (request, params) => {
      signedIn(request);
      const session = target(params);
      if (!PROCESS_ID.test(params.process!)) throw new PyValueError("bad process id");
      const log = await hub.processLog(session, params.process!, 200);
      if (log === null || log === undefined) throw httpError(404);
      return json(log);
    },
    "POST /api/sessions/{session}/command": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const text = pyGet(object(await readJson(request, true)), "text");
      return json(await hub.command(session, pyTruthy(text) ? pyStr(text) : ""));
    },
    "POST /api/sessions/{session}/stop": async (request, params) => {
      signedIn(request);
      return json(await hub.interrupt(target(params)));
    },
    "POST /api/sessions/{session}/archive": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const body = object(await readJson(request, true));
      return json(await hub.archive(session, pyTruthy(pyGet(body, "archived", true))));
    },
    "POST /api/sessions/{session}/pin": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const body = object(await readJson(request, true));
      await hub.pin(session, pyTruthy(pyGet(body, "pinned", true)));
      return json({ ok: true });
    },
    "POST /api/sessions/{session}/title": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const raw = pyGet(object(await readJson(request, true)), "title");
      const title = pySlice(pyStrip(pyTruthy(raw) ? pyStr(raw) : ""), TITLE_MAX);
      if (!title) throw new PyValueError("Give it a title");
      return json(await hub.rename(session, title));
    },
    "GET /api/sessions/{session}/votes": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
      return json(await votes("chat_votes", session));
    },
    "POST /api/sessions/{session}/votes": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
      const body = object(await readJson(request, true));
      const row = pyGet(body, "row_id"), vote = pyGet(body, "vote");
      // `vote in (1, -1, 0)`: True, 1.0 and 0.0 pass too, and go to the agent as sent.
      if (!isInt(row) || ![1, -1, 0].some((allowed) => pyEq(vote, allowed))) throw new PyValueError("Give a reply and a vote");
      await votes("set_vote", session, row, vote);
      return json({ ok: true });
    },
    "GET /api/sessions/{session}/prs": async (request, params) => {
      signedIn(request);
      if (prs === null) throw httpError(404, "PR tracking is not enabled");
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
      const refresh = truthyFlag(new URL(request.url).searchParams.get("refresh"));
      return json({ session, prs: await prs.forSession(session, { refresh, passive: !refresh }) });
    },
    "POST /api/requests/{request}": async (request, params) => {
      signedIn(request);
      const raw = await readJson(request, true);
      if (!hub.connected) throw new LinkConnectionError("offline");
      const result = pyGet(object(raw), "result");
      return json(await hub.answer(params.request!, pyTruthy(result) ? result : new Map()));
    },
  };
}

/** One file's size limit for /api/file (server.py MAX_FILE). */
const MAX_SHOWN_FILE = 25 * 1024 * 1024;
const SHOWN_FILE_CACHE = "private, max-age=86400";
// `SESSION_ID.fullmatch`: unlike `.match`, a trailing newline doesn't pass.
const SESSION_ID_FULL = new RegExp(`^[${WORD_CLASS}.\\-]{1,120}$`, "u");

/** `PureWindowsPath(raw).name`: the last part, splitting on both slashes, after any UNC drive. */
export function windowsName(raw: string) {
  const norm = raw.replaceAll("/", "\\");
  let tail = norm;
  if (norm.startsWith("\\\\")) {
    const start = norm.slice(0, 8).toUpperCase() === "\\\\?\\UNC\\" ? 8 : 2;
    const index = norm.indexOf("\\", start);
    const index2 = index < 0 ? -1 : norm.indexOf("\\", index + 1);
    if (index2 < 0) return "";
    tail = norm.slice(index2 + 1);
  } else if (norm.startsWith("\\")) tail = norm.slice(1);
  else if (norm[1] === ":") tail = norm.slice(norm[2] === "\\" ? 3 : 2);
  const parts = tail.split("\\").filter((part) => part !== "" && part !== ".");
  return parts.at(-1) ?? "";
}

/** `Path(raw).expanduser()` as a string: `~/` from HOME, repeated and trailing slashes and `.` parts dropped. */
function expandedPath(raw: string) {
  const home = process.env.HOME ?? "";
  const text = raw.startsWith("~/") ? home.replace(/\/+$/, "") + raw.slice(1) : raw;
  const root = /^\/\/(?!\/)/.test(text) ? "//" : text.startsWith("/") ? "/" : "";
  const parts = text.split("/").filter((part) => part !== "" && part !== ".");
  return root + parts.join("/") || ".";
}

// The process-wide mimetypes db `mimetypes.guess_type` reads: Python's defaults, then each mime.types file it finds.
const KNOWN_FILES = ["/etc/mime.types", "/etc/httpd/mime.types", "/etc/httpd/conf/mime.types", "/etc/apache/mime.types", "/etc/apache2/mime.types",
  "/usr/local/etc/httpd/conf/mime.types", "/usr/local/lib/netscape/mime.types", "/usr/local/etc/httpd/conf/mime.types", "/usr/local/etc/mime.types"];
const AIOHTTP_ONLY = [".Z", ".br", ".bz2", ".xz"];
const ENCODINGS = new Set([".gz", ".Z", ".bz2", ".xz", ".br"]);
let globalTypes: Map<string, string> | null = null;

function mimeDb() {
  if (globalTypes) return globalTypes;
  const types = new Map(Object.entries(mimetypes.types).filter(([ext]) => !AIOHTTP_ONLY.includes(ext)));
  for (const file of KNOWN_FILES) {
    let text: string;
    try {
      if (!statSync(file).isFile()) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/(?<=\n)/)) {
      const words = pySplit(line);
      const comment = words.findIndex((word) => word.startsWith("#"));
      if (comment >= 0) words.splice(comment);
      if (!words.length) continue;
      for (const suffix of words.slice(1)) types.set(`.${suffix}`, words[0]!);
    }
  }
  return (globalTypes = types);
}

/** `mimetypes.guess_type(name)[0]` for a file name (no slashes), with the host's mime.types read in. */
export function globalGuessType(name: string): string | null {
  let path = name;
  const split = urlsplit(name);
  if (split.scheme.length > 1) {
    if (split.scheme === "data") return split.path.includes(",") ? "text/plain" : null;
    path = URL_PARAMS.has(split.scheme) && split.path.includes(";") ? split.path.slice(0, split.path.indexOf(";")) : split.path;
  }
  let [base, ext] = splitext(path);
  while (mimetypes.suffixes[ext.toLowerCase() as keyof typeof mimetypes.suffixes] !== undefined) [base, ext] = splitext(base + mimetypes.suffixes[ext.toLowerCase() as keyof typeof mimetypes.suffixes]);
  if (ENCODINGS.has(ext)) [base, ext] = splitext(base);
  return mimeDb().get(ext.toLowerCase()) ?? null;
}
const URL_PARAMS = new Set(["", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps", "rtspu", "sip", "sips", "mms", "sftp", "tel"]);

/** `urllib.parse.quote(name, safe="")` */
const quoteAll = (name: string) => Array.from(Buffer.from(name, "utf8")).map((byte) => (/[A-Za-z0-9_.\-~]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)).join("");

/** `_file_response`: pictures, sound, PDFs and HTML open in place; `download` saves any of them. */
function shownFileResponse(request: Request, path: string, raw: string, download: boolean) {
  const name = windowsName(raw);
  const kind = globalGuessType(name) ?? "application/octet-stream";
  const inline = /^(image|audio|video)\//.test(kind) || kind === "application/pdf" || kind === "text/html";
  const disposition = inline && !download ? "inline" : "attachment";
  const plain = Array.from(name, (c) => (c.codePointAt(0)! >= 32 && c.codePointAt(0)! < 127 && c !== '"' && c !== "\\" ? c : "_")).join("");
  return fileResponse(request, path, {
    "Content-Type": kind === "text/html" ? "text/html; charset=utf-8" : kind,
    "Content-Disposition": `${disposition}; filename="${plain}"; filename*=UTF-8''${quoteAll(name)}`,
    "Cache-Control": SHOWN_FILE_CACHE,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": kind === "text/html" && !download ? "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'" : "sandbox",
  });
}

/** `readable`: a regular file (symlinks followed) of at most 25 MiB; any error reading it is no. */
function readable(path: string) {
  try {
    const st = statSync(path);
    return st.isFile() && st.size <= MAX_SHOWN_FILE;
  } catch {
    return false;
  }
}

export type FileHub = Pick<Hub, "connected"> & { open(session: string): Promise<unknown> };

/** GET /api/file: a file the chat's transcript shows (a reply's MEDIA: tag or an image the user attached), and nothing else. */
export function fileRoutes(store: Store, origin: Origin, hub: FileHub, shown: ShownFiles): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  return {
    "GET /api/file": async (request) => {
      requireLogin(store, request, cookie);
      const query = new URL(request.url).searchParams;
      const session = query.get("session") ?? "", raw = query.get("path") ?? "";
      if (!SESSION_ID_FULL.test(session)) throw httpError(404);
      if (!hub.connected) throw new LinkConnectionError("offline");
      if (!raw.startsWith("/") && !raw.startsWith("~/")) throw httpError(404);
      const path = expandedPath(raw);
      const files = await shown.files(session, raw, async () => ((await hub.open(session)) as Record<string, unknown>).messages);
      if (!files.has(raw)) throw httpError(404);
      if (!readable(path)) throw httpError(404);
      return shownFileResponse(request, path, raw, query.get("download") === "1");
    },
  };
}
