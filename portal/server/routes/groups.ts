/**
 * Chat groups, answering as server.py's group handlers do. The same handlers serve the app (signed
 * in, under /api) and the loopback API (bearer token), which is how the agent's group tools reach
 * them. Each takes the portal's store, the chat core (`Hub`) and, when there is one, the read-only
 * transcript inspector.
 */
import { ChatRefs, chatRefsForHub } from "../chat-refs.ts";
import type { Hub } from "../hub/api.ts";
import { STATUS_DONE, STATUS_IDLE, STATUS_NEEDS_YOU, STATUS_WAITING, STATUS_WORKING, cleanSnippet, isBackgroundThread, sortThreads, summarizeCounts, type GroupInspector } from "../overview/overview.ts";
import { SqliteError as DbError } from "../overview/db.ts";
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { PyValueError } from "../pyjson.ts";
import { json, readJson, type Handler } from "../reply.ts";
import { PyFloat, isDict, pyGet, pyIter, pySlice, pyStr, pyStrip, pyTruthy, type Dict } from "../store/python.ts";
import type { Group, Store } from "../store/store.ts";
import { PyFloat as TranscriptFloat } from "../transcript/py.ts";
import { SESSION_ID } from "../transcript/transcript.ts";

/** hub.py's status words, as the hub keeps them (not the overview's). */
const HUB_WORKING = "working", HUB_NEEDS_YOU = "needs you";

export type GroupDeps = {
  store: Store;
  hub: Hub;
  /** `group_overview.GroupInspector`, else null (no state.db to read). */
  inspector: GroupInspector | null;
  /** Shared session <-> chat resolver; defaults to a hub-backed instance. */
  chatRefs?: ChatRefs;
  /** Preview mode: spawn, broadcast and archive-idle only ever answer a dry run. */
  readOnly: boolean;
  clock: () => number;
};

type Thread = Record<string, unknown>;

/** A value as json_response writes it: the overview's floats become the store's, and a whole float keeps its ".0". */
export function pyOut(value: unknown): unknown {
  if (value instanceof TranscriptFloat) return new PyFloat(value.value);
  if (Array.isArray(value)) return value.map(pyOut);
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, pyOut(v)]));
  if (isDict(value) && !(value instanceof PyFloat)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pyOut(v)]));
  return value;
}
const reply = (value: unknown) => json(pyOut(value));
const float = (value: number) => (Number.isInteger(value) ? new PyFloat(value) : value);

/** `dict.get` on a row, a JS object or a Map. A row that isn't a dict is a crash, as in Python. */
function get(row: unknown, key: string, fallback: unknown = null): unknown {
  if (!isDict(row)) throw new TypeError(`'${typeof row}' object has no attribute 'get'`);
  return pyGet(row as Dict, key, fallback);
}
const or = (value: unknown, fallback: unknown) => (pyTruthy(value) ? value : fallback);
/** `{**d}`: a row's fields in order, whether the hub hands it over as an object or a Map. */
const fields = (d: unknown): Record<string, unknown> => (d instanceof Map ? Object.fromEntries(d) : { ...(d as Record<string, unknown>) });

/** `body.get(...)` on JSON that isn't an object is an AttributeError in Python: a 500. */
function object(body: unknown): Dict {
  if (!isDict(body)) throw new TypeError("body is not an object");
  return body as Dict;
}
const has = (body: Dict, key: string) => (body instanceof Map ? body.has(key) : Object.hasOwn(body, key));

/** `Portal._session`: the route's session id, or a 400. */
export function sessionParam(params: Record<string, string>) {
  const session = params.session!;
  if (!SESSION_ID.test(session)) throw new PyValueError("bad session id");
  return session;
}

/** `Portal._hub`: the hub while a gateway is connected, else ConnectionError (a 503). */
export function connected<T extends Pick<Hub, "connected">>(hub: T) {
  if (!hub.connected) throw new LinkConnectionError("offline");
  return hub;
}

export function groupHandlers({ store, hub, inspector, chatRefs, readOnly, clock }: GroupDeps) {
  const refs = chatRefs ?? chatRefsForHub(hub);
  const requestSessions = () => new Set([...hub.requests.values()].map((r) => r.session).filter((s) => pyTruthy(s)));

  function fallbackStatus(row: unknown, explicit: unknown = null, archived = false) {
    const sid = get(row, "id") as string;
    if (requestSessions().has(sid) || hub.status.get(sid) === HUB_NEEDS_YOU) return STATUS_NEEDS_YOU;
    if (hub.running.has(sid) || hub.status.get(sid) === HUB_WORKING) return STATUS_WORKING;
    if (pyTruthy(explicit)) return explicit;
    return archived ? STATUS_DONE : STATUS_IDLE;
  }

  function inspectChats(chats: Set<unknown>): Map<unknown, Thread> {
    if (!chats.size || inspector === null || !inspector.available) return new Map();
    try {
      return inspector.inspectChats([...chats], {
        hub_status: new Map(hub.status), request_sessions: [...requestSessions()], thread_meta: store.threadMetaMap(),
      });
    } catch (error) {
      if (error instanceof DbError) {
        console.warn(`portal: group inspector read failed: ${(error as Error).message}`);
        return new Map();
      }
      throw error;
    }
  }

  /** `_group_threads`: every thread of the group, archived ones too, sorted. */
  async function groupThreads(group: Group): Promise<Thread[]> {
    const chats = new Set<unknown>(store.groupChats(group.id));
    if (!chats.size) return [];
    const metaMap = store.threadMetaMap();
    const inspected = inspectChats(chats);
    if (inspected.size) return sortThreads([...inspected.values()]) as Thread[];

    // No read-only state.db inspector: build the threads from the hub's lists.
    const live = connected(hub);
    const [activeRows, archivedRaw] = await Promise.all([live.sessions(), live.backend("archived_sessions")]);
    const threads: Thread[] = [];
    const seen = new Set<unknown>();
    const requests = requestSessions();
    for (const row of activeRows) {
      const chat = get(row, "chat"), id = get(row, "id"), title = get(row, "title");
      if (!chats.has(chat)) continue;
      seen.add(id);
      const meta = metaMap.get(chat as string);
      const status = fallbackStatus(row, meta?.task_state ?? null, false);
      threads.push({
        id, chat, title, status, task_state: meta?.task_state ?? null,
        reason: status === STATUS_NEEDS_YOU && requests.has(id as string) ? "Needs approval" : "", activity: "",
        summary: or(meta?.summary, null) ?? cleanSnippet(or(get(row, "preview"), "")),
        last_active: or(get(row, "started_at"), new PyFloat(0)), started_at: or(get(row, "started_at"), new PyFloat(0)),
        message_count: or(get(row, "message_count"), 0), pinned: pyTruthy(get(row, "pinned")), archived: false,
        background: isBackgroundThread({ archived: false, title, parent: null, chat_id: chat }),
        prs: [], previews: [], branch: null, links: pyIter(or(meta?.links, [])), parent: null,
      });
    }
    for (const row of pyIter(archivedRaw)) {
      const chat = get(row, "chat_id");
      if (!chats.has(chat) || seen.has(get(row, "id"))) continue;
      const meta = metaMap.get(chat as string);
      const status = fallbackStatus(row, meta?.task_state ?? null, true);
      threads.push({
        id: get(row, "id"), chat, title: or(get(row, "title"), or(get(row, "preview"), "untitled")), status, task_state: meta?.task_state ?? null,
        reason: status === STATUS_DONE ? "Archived" : "", activity: "",
        summary: or(meta?.summary, null) ?? cleanSnippet(or(get(row, "preview"), "")),
        last_active: or(get(row, "started_at"), new PyFloat(0)), started_at: or(get(row, "started_at"), new PyFloat(0)),
        message_count: or(get(row, "message_count"), 0), pinned: pyTruthy(get(row, "pinned")), archived: true, background: true,
        prs: [], previews: [], branch: null, links: pyIter(or(meta?.links, [])), parent: null,
      });
    }
    return sortThreads(threads) as Thread[];
  }

  const changed = () => hub.broadcast({ kind: "sessions.changed" });

  /** `_ensure_lead_member`: store the lead by stable chat id, ensure membership, and return the live view. */
  async function ensureLeadMember(group: Group): Promise<Group> {
    const lead = group.lead_session;
    if (!lead || !hub.connected) return group;
    const chat = await refs.toChat(lead);
    if (pyTruthy(chat)) {
      const chatId = chat as string;
      if (chatId !== lead) group = store.updateGroup(group.id, { lead_session: chatId });
      store.setChatGroup(chatId, group.id);
      store.clearLeadSession(chatId, group.id);
      if (chatId !== lead) store.clearLeadSession(lead, group.id);
    }
    return refs.resolveGroup(group);
  }

  const active = async (group: Group) => (await groupThreads(group)).filter((t) => !pyTruthy(t.archived));
  const summary = (targets: Thread[]) => targets.map((t) => ({ id: t.id, title: t.title, status: t.status }));
  function selection(body: Dict) {
    const selected = get(body, "sessions");
    if (selected !== null && !Array.isArray(selected)) throw new PyValueError("sessions must be a list of session ids");
    return selected === null ? null : new Set(selected.map((s) => pyStr(s)));
  }

  /** Every group, each with its goal, status counts, and chats (newest first). A group can be empty. */
  const groups: Handler = async () => {
    let rows: Awaited<ReturnType<Hub["sessions"]>> = [], member = new Map<string, Group>();
    try {
      rows = await connected(hub).sessions();
      member = store.chatGroups();
    } catch (error) {
      if (!(error instanceof LinkConnectionError)) throw error;
    }
    const known = refs.observe(rows);
    const groupedChats = new Set<unknown>(rows.map((row) => get(row, "chat")).filter((chat) => member.has(chat as string)));
    const inspected = groupedChats.size ? inspectChats(groupedChats) : new Map<unknown, Thread>();
    const metaMap = groupedChats.size ? store.threadMetaMap() : new Map();
    const resolved = await refs.resolveGroups(store.groups(), known);
    const out = resolved.map((group) => ({
      ...group, chats: [] as unknown[],
      counts: { total: 0, [STATUS_WORKING]: 0, [STATUS_NEEDS_YOU]: 0, [STATUS_WAITING]: 0, [STATUS_IDLE]: 0, [STATUS_DONE]: 0 } as Record<string, number>,
    }));
    const byId = new Map(out.map((group) => [group.id, group]));
    for (const row of rows) {
      const chat = get(row, "chat"), id = get(row, "id");
      const group = member.get(chat as string);
      if (!group) continue;
      const info = inspected.get(id);
      const meta = metaMap.get(chat);
      const status = info ? get(info, "status") : fallbackStatus(row, meta?.task_state ?? null);
      const entry = byId.get(group.id)!;
      entry.chats.push({
        session: id, title: get(row, "title"), status, task_state: meta?.task_state ?? null,
        summary: info ? get(info, "summary") : or(meta?.summary, ""), is_lead: id === entry.lead_session,
      });
      entry.counts.total!++;
      if (typeof status === "string" && Object.hasOwn(entry.counts, status)) entry.counts[status]!++;
    }
    return reply(out);
  };

  const createGroup: Handler = async (request) => {
    const body = object(await readJson(request, true));
    let group = store.createGroup(get(body, "name"), or(get(body, "color"), null), or(get(body, "goal"), ""), get(body, "lead_session"));
    group = await ensureLeadMember(group);
    await changed();
    return reply(group);
  };

  const updateGroup: Handler = async (request, params) => {
    const raw = await readJson(request, true);
    const body = object(raw);
    const changes: Parameters<Store["updateGroup"]>[1] = { name: get(body, "name"), color: or(get(body, "color"), null) };
    if (has(body, "goal")) changes.goal = get(body, "goal");
    if (has(body, "lead_session")) changes.lead_session = get(body, "lead_session");
    let group = store.updateGroup(params.group, changes);
    if (has(body, "lead_session") && group.lead_session) group = await ensureLeadMember(group);
    else group = await refs.resolveGroup(group);
    await changed();
    return reply(group);
  };

  const deleteGroup: Handler = async (_request, params) => {
    const group = await refs.resolveGroup(store.deleteGroup(params.group));
    await changed();
    return reply(group);
  };

  /** Put a chat in a group (`group`: id or name), or take it out (`group`: null). */
  const setGroup: Handler = async (request, params) => {
    const session = sessionParam(params);
    const raw = await readJson(request, true);
    const live = connected(hub);
    const chat = await live.backend("chat_of", session);
    if (!pyTruthy(chat)) throw new PyValueError("Only portal chats can be grouped");
    const chatId = chat as string;
    refs.remember(session, chatId);
    const group = store.setChatGroup(chatId, or(get(object(raw), "group"), null));
    store.clearLeadSession(chatId, group ? group.id : null);
    if (chatId !== session) store.clearLeadSession(session, group ? group.id : null);
    await changed();
    return reply({ session, group: group ? await refs.resolveGroup(group) : null });
  };

  /** A portal thread's explicit task_state, short summary, or artifact links. */
  const setThreadMeta: Handler = async (request, params) => {
    const session = sessionParam(params);
    const body = await readJson(request, true);
    if (!isDict(body)) throw new PyValueError("Send a JSON object");
    const live = connected(hub);
    const chat = await live.backend("chat_of", session);
    if (!pyTruthy(chat)) throw new PyValueError("Only portal chats support group thread metadata");
    const changes: Parameters<Store["setThreadMeta"]>[1] = {};
    for (const key of ["task_state", "summary", "links"] as const) if (has(body as Dict, key)) changes[key] = get(body, key);
    const saved = store.setThreadMeta(chat as string, changes);
    await changed();
    return reply({ session, ...saved });
  };

  /** Live group state: lead chat, child threads, status counts, and extracted artifacts. */
  const groupOverview: Handler = async (_request, params) => {
    const raw = store.group(params.group);
    const threads = await groupThreads(raw);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    const lead = group.lead_session;
    const shown = threads.map((t) => {
      const { chat: _chat, ...rest } = fields(t);
      return { ...rest, is_lead: rest.id === lead };
    });
    const children = shown.filter((t) => !t.is_lead);
    return reply({
      group, lead_session: lead, lead: shown.find((t) => t.is_lead) ?? null, children, now: float(clock()), read_only: readOnly,
      counts: summarizeCounts(threads), child_counts: summarizeCounts(children), threads: shown,
    });
  };

  /** A new thread inside the group, optionally starting from its shared goal. */
  const groupSpawn: Handler = async (request, params) => {
    const raw = store.group(params.group);
    const body = object(await readJson(request, true));
    const text = pyStrip(pyStr(or(get(body, "text"), "")));
    if (!text) throw new PyValueError("Write a prompt first");
    const title = pySlice(pyStrip(pyStr(or(get(body, "title"), ""))), 200) || null;
    const inheritGoal = get(body, "inherit_goal", true) !== false;
    const dryRun = pyTruthy(get(body, "dry_run")) || readOnly;
    const composed = inheritGoal && raw.goal ? `[Group goal: ${raw.name}]\n${raw.goal}\n\n${text}` : text;
    if (dryRun) return reply({ dry_run: true, read_only: readOnly, group: await refs.resolveGroup(raw), title, composed_text: composed });
    const live = connected(hub);
    const pick = !new URL(request.url).pathname.startsWith("/api/") || pyTruthy(get(body, "preset")) ? store.spawnPick(body) : null;
    const created = await live.create(composed, [], title, null, false, false, or(get(body, "from"), null), pick);
    const chat = await live.backend("chat_of", get(created, "session"));
    if (pyTruthy(chat)) store.setChatGroup(chat as string, raw.id);
    await changed();
    return reply({ dry_run: false, read_only: false, group: await refs.resolveGroup(raw), ...fields(created) });
  };

  /** A follow-up to chosen or active threads of the group (or a preview of who would get it). */
  const groupBroadcast: Handler = async (request, params) => {
    const raw = store.group(params.group);
    const body = object(await readJson(request, true));
    const text = pyStrip(pyStr(or(get(body, "text"), "")));
    if (!text) throw new PyValueError("Write a follow-up message first");
    const scope = pyStr(or(get(body, "scope"), "active"));
    const wanted = selection(body);
    const threads = await active(raw);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    let targets: Thread[];
    if (wanted !== null) targets = threads.filter((t) => wanted.has(t.id as string));
    else if (scope === STATUS_NEEDS_YOU) targets = threads.filter((t) => t.status === STATUS_NEEDS_YOU);
    else if (scope === STATUS_WORKING) targets = threads.filter((t) => t.status === STATUS_WORKING);
    else if (scope === "active") targets = threads.filter((t) => !pyTruthy(t.background));
    else throw new PyValueError("Pick a scope from active, needs_you, working, or pass sessions");
    const dryRun = pyTruthy(get(body, "dry_run")) || readOnly;
    if (dryRun) return reply({ dry_run: true, read_only: readOnly, group, text, targets: summary(targets), sent: [], failed: [] });
    const live = connected(hub);
    const sender = or(get(body, "from"), null);
    const sent: unknown[] = [], failed: unknown[] = [];
    for (const target of targets) {
      try {
        await live.send(target.id as string, text, [], sender);
        sent.push(target.id);
      } catch (error) {
        // One thread failing must not hide the others' deliveries.
        failed.push({ id: target.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    await changed();
    return reply({ dry_run: false, read_only: false, group, text, targets: summary(targets), sent, failed });
  };

  /** Archive the group's idle and finished threads (or preview which). */
  const groupArchiveIdle: Handler = async (request, params) => {
    const raw = store.group(params.group);
    // `await request.json() if request.can_read_body else {}`
    const empty = (await request.clone().arrayBuffer()).byteLength === 0;
    const body = object(empty ? new Map() : await readJson(request, true));
    const wanted = selection(body);
    const threads = await active(raw);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    const targets = wanted !== null
      ? threads.filter((t) => wanted.has(t.id as string))
      : threads.filter((t) => t.id !== group.lead_session && !pyTruthy(t.pinned) && (t.status === STATUS_IDLE || t.status === STATUS_DONE));
    if (pyTruthy(get(body, "dry_run")) || readOnly) return reply({ dry_run: true, read_only: readOnly, group, targets: summary(targets), archived: [] });
    const live = connected(hub);
    const archived: unknown[] = [];
    for (const target of targets) {
      await live.archive(target.id as string, true);
      archived.push(target.id);
    }
    await changed();
    return reply({ dry_run: false, read_only: readOnly, group, targets: summary(targets), archived });
  };

  return { groups, createGroup, updateGroup, deleteGroup, setGroup, setThreadMeta, groupOverview, groupSpawn, groupBroadcast, groupArchiveIdle };
}

export type GroupHandlers = ReturnType<typeof groupHandlers>;

/** The app's group routes, signed in. `signedIn` is `_require`. */
export function groupRoutes(handlers: GroupHandlers, signedIn: (request: Request) => unknown): Record<string, Handler> {
  const auth = (handler: Handler): Handler => (request, params) => {
    signedIn(request);
    return handler(request, params);
  };
  return {
    "POST /api/sessions/{session}/group": auth(handlers.setGroup),
    "GET /api/groups": auth(handlers.groups),
    "POST /api/groups": auth(handlers.createGroup),
    "GET /api/groups/{group}": auth(handlers.groupOverview),
    "GET /api/groups/{group}/overview": auth(handlers.groupOverview),
    "POST /api/groups/{group}/spawn": auth(handlers.groupSpawn),
    "POST /api/groups/{group}/broadcast": auth(handlers.groupBroadcast),
    "POST /api/groups/{group}/archive-idle": auth(handlers.groupArchiveIdle),
    "POST /api/groups/{group}": auth(handlers.updateGroup),
    "POST /api/groups/{group}/remove": auth(handlers.deleteGroup),
  };
}
