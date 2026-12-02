/**
 * The public chat routes, answering as server.py does: the chat list and one chat's transcript
 * page. Each takes the hub (hub/api.ts), the store and, for grouped chats, the group inspector.
 */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { SqliteError } from "../overview/db.ts";
import { STATUS_IDLE, STATUS_NEEDS_YOU, STATUS_WORKING, type InspectOptions, type Thread } from "../overview/overview.ts";
import { PyValueError } from "../pyjson.ts";
import { json, requireLogin, type Handler, type Origin } from "../reply.ts";
import { PyFloat } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { shownFiles } from "../transcript/media.ts";
import { PyLibraryValueError, pyIntText } from "../transcript/py.ts";
import { DIGITS } from "../transcript/unicode-tables.ts";
import { SESSION_ID, forApp, page } from "../transcript/transcript.ts";
import type { Hub } from "../hub/api.ts";

/** The hub as these routes use it. */
export type SessionsHub = Pick<Hub, "connected" | "inboxes" | "requests" | "status" | "running"> & {
  sessions(): Promise<Record<string, unknown>[]>;
  archived(): Promise<unknown>;
  open(session: string): Promise<unknown>;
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
      const opened = (await hub.open(session)) as Record<string, unknown>;
      shown.remember(session, opened.messages);
      // Only the Notifications chat keeps a read mark, so other chats skip relisting every chat.
      if (hub.connected && (hub.inboxes === null || hub.inboxes.has(session))) {
        const listed = (await hub.sessions()).find((row) => row.id === session);
        if (listed && listed.notifications) store.setMeta(`seen:${session}`, listed.message_count);
      }
      const query = new URL(request.url).searchParams;
      const window: { before?: number; since?: number } = {};
      for (const key of ["before", "since"] as const) {
        const raw = query.get(key);
        if (raw !== null) window[key] = index(raw);
      }
      const [start, rows] = page(opened.messages, window);
      opened.messages = rows.map(forApp);
      opened.start = start;
      return json(opened);
    },
  };
}
