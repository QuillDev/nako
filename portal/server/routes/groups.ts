/** Chat group handlers, shared by the public `/api` routes and loopback API. */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { ChatRefs, chatRefsForHub } from "../chat-refs.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { SqliteError as DbError } from "../overview/db.ts";
import { STATUS_DONE, STATUS_IDLE, STATUS_NEEDS_YOU, STATUS_WAITING, STATUS_WORKING, cleanSnippet, isBackgroundThread, sortThreads, summarizeCounts, type GroupInspector } from "../overview/overview.ts";
import { json, jsonObject as object, readJson, type Handler } from "../reply.ts";
import type { Group, Store } from "../store/store.ts";
import { SESSION_ID } from "../transcript/transcript.ts";

const HUB_WORKING = "working", HUB_NEEDS_YOU = "needs you";

export type GroupDeps = {
  store: Store;
  hub: Hub;
  inspector: GroupInspector | null;
  chatRefs?: ChatRefs;
  readOnly: boolean;
  clock: () => number;
};

type Thread = Record<string, unknown>;

export function sessionParam(params: Record<string, string>) {
  const session = params.session!;
  if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
  return session;
}

export function connected<T extends Pick<Hub, "connected">>(hub: T) {
  if (!hub.connected) throw new LinkConnectionError("offline");
  return hub;
}

export function groupHandlers({ store, hub, inspector, chatRefs, readOnly, clock }: GroupDeps) {
  const refs = chatRefs ?? chatRefsForHub(hub);
  const requestSessions = () => new Set([...hub.requests.values()].map((r) => r.session).filter(Boolean));

  function fallbackStatus(row: Record<string, unknown>, explicit: unknown = null, archived = false) {
    const sid = String(row.id ?? "");
    if (requestSessions().has(sid) || hub.status.get(sid) === HUB_NEEDS_YOU) return STATUS_NEEDS_YOU;
    if (hub.running.has(sid) || hub.status.get(sid) === HUB_WORKING) return STATUS_WORKING;
    if (explicit) return explicit;
    return archived ? STATUS_DONE : STATUS_IDLE;
  }

  function inspectChats(chats: Set<string>): Map<string, Thread> {
    if (!chats.size || inspector === null || !inspector.available) return new Map();
    try {
      return inspector.inspectChats([...chats], {
        hub_status: new Map(hub.status),
        request_sessions: [...requestSessions()],
        thread_meta: store.threadMetaMap(),
      });
    } catch (error) {
      if (error instanceof DbError) {
        console.warn(`portal: group inspector read failed: ${error.message}`);
        return new Map();
      }
      throw error;
    }
  }

  async function groupThreads(group: Group): Promise<Thread[]> {
    const chats = new Set<string>(store.groupChats(group.id));
    if (!chats.size) return [];
    const metaMap = store.threadMetaMap();
    const inspected = inspectChats(chats);
    if (inspected.size) return sortThreads([...inspected.values()]);

    const live = connected(hub);
    const [activeRows, archivedRaw] = await Promise.all([live.sessions(), live.backend("archived_sessions")]);
    const threads: Thread[] = [];
    const seen = new Set<unknown>();
    const requests = requestSessions();
    for (const row of activeRows) {
      const chat = typeof row.chat === "string" ? row.chat : "";
      if (!chats.has(chat)) continue;
      seen.add(row.id);
      const meta = metaMap.get(chat);
      const status = fallbackStatus(row as unknown as Record<string, unknown>, meta?.task_state ?? null, false);
      threads.push({
        id: row.id, chat, title: row.title, status, task_state: meta?.task_state ?? null,
        reason: status === STATUS_NEEDS_YOU && requests.has(row.id) ? "Needs approval" : "", activity: "",
        summary: meta?.summary || cleanSnippet(row.preview || ""),
        last_active: row.started_at || 0, started_at: row.started_at || 0,
        message_count: row.message_count || 0, pinned: Boolean(row.pinned), archived: false,
        background: isBackgroundThread({ archived: false, title: row.title, parent: null, chat_id: chat }),
        prs: [], previews: [], branch: null, links: meta?.links ?? [], parent: null,
      });
    }
    for (const row of Array.isArray(archivedRaw) ? archivedRaw : []) {
      if (!isRecord(row)) continue;
      const chat = typeof row.chat_id === "string" ? row.chat_id : "";
      if (!chats.has(chat) || seen.has(row.id)) continue;
      const meta = metaMap.get(chat);
      const status = fallbackStatus(row, meta?.task_state ?? null, true);
      threads.push({
        id: row.id, chat, title: row.title || row.preview || "untitled", status, task_state: meta?.task_state ?? null,
        reason: status === STATUS_DONE ? "Archived" : "", activity: "",
        summary: meta?.summary || cleanSnippet(row.preview || ""),
        last_active: row.started_at || 0, started_at: row.started_at || 0,
        message_count: row.message_count || 0, pinned: Boolean(row.pinned), archived: true, background: true,
        prs: [], previews: [], branch: null, links: meta?.links ?? [], parent: null,
      });
    }
    return sortThreads(threads);
  }

  const changed = () => hub.broadcast({ kind: "sessions.changed" });

  async function ensureLeadMember(group: Group): Promise<Group> {
    const lead = group.lead_session;
    if (!lead || !hub.connected) return group;
    const chat = await refs.toChat(lead);
    if (chat) {
      if (chat !== lead) group = store.updateGroup(group.id, { lead_session: chat });
      store.setChatGroup(chat, group.id);
      store.clearLeadSession(chat, group.id);
      if (chat !== lead) store.clearLeadSession(lead, group.id);
    }
    return refs.resolveGroup(group);
  }

  const active = async (group: Group) => (await groupThreads(group)).filter((t) => !t.archived);
  const summary = (targets: Thread[]) => targets.map((t) => ({ id: t.id, title: t.title, status: t.status }));
  function selection(body: Record<string, unknown>) {
    const selected = body.sessions ?? null;
    if (selected !== null && !Array.isArray(selected)) throw new BadRequestError("sessions must be a list of session ids");
    return selected === null ? null : new Set(selected.map(String));
  }

  const groups: Handler = async () => {
    let rows: Awaited<ReturnType<Hub["sessions"]>> = [], member = new Map<string, Group>();
    try {
      rows = await connected(hub).sessions();
      member = store.chatGroups();
    } catch (error) {
      if (!(error instanceof LinkConnectionError)) throw error;
    }
    const known = refs.observe(rows);
    const groupedChats = new Set<string>(
      rows.map((row) => row.chat).filter((chat): chat is string => typeof chat === "string" && member.has(chat)),
    );
    const inspected = groupedChats.size ? inspectChats(groupedChats) : new Map<string, Thread>();
    const metaMap = groupedChats.size ? store.threadMetaMap() : new Map();
    const resolved = await refs.resolveGroups(store.groups(), known);
    const out = resolved.map((group) => ({
      ...group,
      chats: [] as unknown[],
      counts: { total: 0, [STATUS_WORKING]: 0, [STATUS_NEEDS_YOU]: 0, [STATUS_WAITING]: 0, [STATUS_IDLE]: 0, [STATUS_DONE]: 0 } as Record<string, number>,
    }));
    const byId = new Map(out.map((group) => [group.id, group]));
    for (const row of rows) {
      const chat = typeof row.chat === "string" ? row.chat : "";
      const group = member.get(chat);
      if (!group) continue;
      const info = inspected.get(row.id);
      const meta = metaMap.get(chat);
      const status = info ? info.status : fallbackStatus(row as unknown as Record<string, unknown>, meta?.task_state ?? null);
      const entry = byId.get(group.id)!;
      entry.chats.push({
        session: row.id, title: row.title, status, task_state: meta?.task_state ?? null,
        summary: info ? info.summary : (meta?.summary ?? ""), is_lead: row.id === entry.lead_session,
      });
      entry.counts.total!++;
      if (typeof status === "string" && Object.hasOwn(entry.counts, status)) entry.counts[status]!++;
    }
    return json(out);
  };

  const createGroup: Handler = async (request) => {
    const body = object(await readJson(request));
    let group = store.createGroup(body.name, body.color || null, body.goal || "", body.lead_session);
    group = await ensureLeadMember(group);
    await changed();
    return json(group);
  };

  const updateGroup: Handler = async (request, params) => {
    const body = object(await readJson(request));
    const changes: Parameters<Store["updateGroup"]>[1] = { name: body.name, color: body.color || null };
    if (Object.hasOwn(body, "goal")) changes.goal = body.goal;
    if (Object.hasOwn(body, "lead_session")) changes.lead_session = body.lead_session;
    let group = store.updateGroup(params.group, changes);
    if (Object.hasOwn(body, "lead_session") && group.lead_session) group = await ensureLeadMember(group);
    else group = await refs.resolveGroup(group);
    await changed();
    return json(group);
  };

  const deleteGroup: Handler = async (_request, params) => {
    const group = await refs.resolveGroup(store.deleteGroup(params.group));
    await changed();
    return json(group);
  };

  const setGroup: Handler = async (request, params) => {
    const session = sessionParam(params);
    const body = object(await readJson(request));
    const live = connected(hub);
    const chat = await live.backend("chat_of", session);
    if (typeof chat !== "string" || !chat) throw new BadRequestError("Only portal chats can be grouped");
    refs.remember(session, chat);
    const group = store.setChatGroup(chat, body.group || null);
    store.clearLeadSession(chat, group ? group.id : null);
    if (chat !== session) store.clearLeadSession(session, group ? group.id : null);
    await changed();
    return json({ session, group: group ? await refs.resolveGroup(group) : null });
  };

  const setThreadMeta: Handler = async (request, params) => {
    const session = sessionParam(params);
    const body = await readJson(request);
    if (!isRecord(body)) throw new BadRequestError("Send a JSON object");
    const live = connected(hub);
    const chat = await live.backend("chat_of", session);
    if (typeof chat !== "string" || !chat) throw new BadRequestError("Only portal chats support group thread metadata");
    const changes: Parameters<Store["setThreadMeta"]>[1] = {};
    for (const key of ["task_state", "summary", "links"] as const) if (Object.hasOwn(body, key)) changes[key] = body[key];
    const saved = store.setThreadMeta(chat, changes);
    await changed();
    return json({ session, ...saved });
  };

  const groupOverview: Handler = async (_request, params) => {
    const raw = store.group(params.group);
    const threads = await groupThreads(raw);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    const lead = group.lead_session;
    const shown = threads.map(({ chat: _chat, ...rest }) => ({ ...rest, is_lead: rest.id === lead }));
    const children = shown.filter((t) => !t.is_lead);
    return json({
      group, lead_session: lead, lead: shown.find((t) => t.is_lead) ?? null, children, now: clock(), read_only: readOnly,
      counts: summarizeCounts(threads), child_counts: summarizeCounts(children), threads: shown,
    });
  };

  const groupSpawn: Handler = async (request, params) => {
    const raw = store.group(params.group);
    const body = object(await readJson(request));
    const text = (body.text ? String(body.text) : "").trim();
    if (!text) throw new BadRequestError("Write a prompt first");
    const title = Array.from((body.title ? String(body.title) : "").trim()).slice(0, 200).join("") || null;
    const inheritGoal = body.inherit_goal !== false;
    const dryRun = Boolean(body.dry_run) || readOnly;
    const composed = inheritGoal && raw.goal ? `[Group goal: ${raw.name}]\n${raw.goal}\n\n${text}` : text;
    if (dryRun) return json({ dry_run: true, read_only: readOnly, group: await refs.resolveGroup(raw), title, composed_text: composed });
    const live = connected(hub);
    const pick = !new URL(request.url).pathname.startsWith("/api/") || body.preset ? store.spawnPick(body) : null;
    const created = await live.create(composed, [], title, null, false, false, body.from || null, pick);
    const chat = await live.backend("chat_of", created.session);
    if (typeof chat === "string" && chat) store.setChatGroup(chat, raw.id);
    await changed();
    return json({ dry_run: false, read_only: false, group: await refs.resolveGroup(raw), ...created });
  };

  const groupBroadcast: Handler = async (request, params) => {
    const raw = store.group(params.group);
    const body = object(await readJson(request));
    const text = (body.text ? String(body.text) : "").trim();
    if (!text) throw new BadRequestError("Write a follow-up message first");
    const scope = body.scope ? String(body.scope) : "active";
    const wanted = selection(body);
    const threads = await active(raw);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    let targets: Thread[];
    if (wanted !== null) targets = threads.filter((t) => wanted.has(t.id as string));
    else if (scope === STATUS_NEEDS_YOU) targets = threads.filter((t) => t.status === STATUS_NEEDS_YOU);
    else if (scope === STATUS_WORKING) targets = threads.filter((t) => t.status === STATUS_WORKING);
    else if (scope === "active") targets = threads.filter((t) => !t.background);
    else throw new BadRequestError("Pick a scope from active, needs_you, working, or pass sessions");
    const dryRun = Boolean(body.dry_run) || readOnly;
    if (dryRun) return json({ dry_run: true, read_only: readOnly, group, text, targets: summary(targets), sent: [], failed: [] });
    const live = connected(hub);
    const sender = body.from || null;
    const sent: unknown[] = [], failed: unknown[] = [];
    for (const target of targets) {
      try {
        await live.send(target.id as string, text, [], sender);
        sent.push(target.id);
      } catch (error) {
        failed.push({ id: target.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    await changed();
    return json({ dry_run: false, read_only: false, group, text, targets: summary(targets), sent, failed });
  };

  const groupArchiveIdle: Handler = async (request, params) => {
    const raw = store.group(params.group);
    const empty = (await request.clone().arrayBuffer()).byteLength === 0;
    const body = empty ? {} : object(await readJson(request));
    const wanted = selection(body);
    const threads = await active(raw);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    const targets = wanted !== null
      ? threads.filter((t) => wanted.has(t.id as string))
      : threads.filter((t) => t.id !== group.lead_session && !t.pinned && (t.status === STATUS_IDLE || t.status === STATUS_DONE));
    if (body.dry_run || readOnly) return json({ dry_run: true, read_only: readOnly, group, targets: summary(targets), archived: [] });
    const live = connected(hub);
    const archived: unknown[] = [];
    for (const target of targets) {
      await live.archive(target.id as string, true);
      archived.push(target.id);
    }
    await changed();
    return json({ dry_run: false, read_only: readOnly, group, targets: summary(targets), archived });
  };

  return { groups, createGroup, updateGroup, deleteGroup, setGroup, setThreadMeta, groupOverview, groupSpawn, groupBroadcast, groupArchiveIdle };
}

export type GroupHandlers = ReturnType<typeof groupHandlers>;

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
