/**
 * The loopback API (local_api.py): starts and steers chats for scripts on this machine (an agent
 * handing work to a new thread with `spawn_thread`), and carries the agent's group and PR tools. Served
 * on its own loopback port, never through the public origin; every call carries the token from a
 * 0600 file only this account can read. The agent parses these answers, so they match Python's
 * byte for byte. `/gateway` (the agent's link) is passed in by whoever owns it.
 */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { ChatRefs, chatRefsForHub } from "../chat-refs.ts";
import type { Hub } from "../hub/api.ts";
import { PyError, get as prGet, isDict as prIsDict, toInt } from "../prs/py.ts";
import { parsePrRef } from "../prs/logic.ts";
import { PyValueError } from "../pyjson.ts";
import { HttpError, compile, find, json, readJson, serverError, unquotePath, unrouted, type Handler } from "../reply.ts";
import { StoreError, pySlice, pyStr, pyStrip, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { PyValueError as TranscriptValueError, pyLower } from "../transcript/py.ts";
import { connected, sessionParam, type GroupHandlers } from "./groups.ts";

// Maximum tool result text returned by local transcript reads.
const TOOL_RESULT_CHARS = 600;

export type LocalDeps = { store: Store; hub: Hub; groups: GroupHandlers; chatRefs?: ChatRefs; gateway?: Handler };

/** `body.get(...)` on JSON that isn't an object is an AttributeError in Python: a 500. */
function object(body: unknown) {
  if (!prIsDict(body)) throw new TypeError("body is not an object");
  return body as Record<string, unknown>;
}
const get = (body: Record<string, unknown>, key: string) => prGet(body, key);
const or = (value: unknown, fallback: unknown) => (pyTruthy(value) ? value : fallback);

/** `brief`: the body and its text, refused when there's nothing to say. */
async function brief(request: Request) {
  const body = object(await readJson(request));
  const text = pyStr(or(get(body, "text"), ""));
  if (!pyStrip(text)) throw new PyValueError("Write something first");
  return { body, text };
}

/** `max(low, min(int(raw or fallback), high))` on a query parameter. */
function bounded(raw: string | null, fallback: number, low: number, high: number) {
  return Math.max(low, Math.min(Number(toInt(raw || String(fallback))), high));
}

/** `(value or "")[:n]` for the str or list a transcript row holds. */
function cut(value: unknown, n: number) {
  const v = or(value, "");
  if (typeof v === "string") return pySlice(v, n);
  if (Array.isArray(v)) return v.slice(0, n);
  throw new TypeError("not sliceable");
}

/** `(m.get("text") or "").strip()` is truthy */
function spoken(m: Record<string, unknown>) {
  const text = or(m.text, "");
  if (typeof text !== "string") throw new TypeError("'text' has no strip");
  return pyStrip(text) !== "";
}

function sessionRoutes({ store, hub, groups, chatRefs }: LocalDeps): Record<string, Handler> {
  const refs = chatRefs ?? chatRefsForHub(hub);
  return {
    "GET /profiles/{profile}/presets": (_request, params) => json(store.modelPicks(params.profile).presets),
    "POST /profiles/{profile}/presets": async (request, { profile }) => {
      const raw = await readJson(request, true);
      const body = raw instanceof Map ? Object.fromEntries(raw) : object(raw);
      const action = body.action;
      let value: Record<string, unknown>;
      if (action === "create") value = { id: store.newPresetId(), name: body.name, pick: body.pick };
      else if (action === "edit" || action === "remove") {
        const preset = store.findPreset(body.preset, profile);
        if (action === "remove") return json(store.removeModelPreset(preset.id, profile).presets);
        value = { ...preset };
        if (Object.hasOwn(body, "pick")) value.pick = { ...preset.pick, ...Object.fromEntries(body.pick as Map<string, unknown>) };
      } else throw new PyValueError("Choose create, edit or remove");
      for (const key of ["name", "icon", "instructions"]) if (Object.hasOwn(body, key)) value[key] = body[key];
      return json(store.putModelPreset(value, profile).presets);
    },
    "POST /sessions": async (request) => {
      const { body, text } = await brief(request);
      const live = connected(hub);
      return json(await live.create(text, [], or(get(body, "title"), null) as string | null, or(get(body, "cwd"), null) as string | null,
        pyTruthy(get(body, "yolo")), pyTruthy(get(body, "archived")), or(get(body, "from"), null), store.spawnPick(body)));
    },
    /** Where a chat stands, for an agent following it: running or not, open questions, its last
     * few messages (?last=, default 4) and with ?tools=N the last N tool calls among them. */
    "GET /sessions/{session}": async (request, params) => {
      const session = sessionParam(params);
      const query = new URL(request.url).searchParams;
      const last = bounded(query.get("last"), 4, 1, 50);
      const tools = bounded(query.get("tools"), 0, 0, 50);
      const opened = await hub.threadStatus(session, last, tools);
      const rows = or(opened.messages, []) as Record<string, unknown>[];
      const said = rows.flatMap((m, i) => ((m.role === "user" || m.role === "assistant") && spoken(m) ? [i] : []));
      const window = said.slice(-last);
      const calls = tools ? rows.slice(window.length ? window[0] : 0).filter((m) => m.role === "tool").slice(-tools) : [];
      const read: Record<string, unknown> = {
        session: params.session,
        title: opened.title ?? null,
        running: pyTruthy(opened.running),
        status: opened.status ?? null,
        requests: or(opened.requests, []),
        gateway: Object.hasOwn(opened, "gateway") ? opened.gateway : true,
        last_active: opened.last_active ?? null,
        messages: window.map((i) => ({ role: rows[i]!.role, text: rows[i]!.text })),
      };
      if (tools) read.tools = calls.map((m) => ({ name: m.name ?? null, context: or(m.context, ""), result: cut(m.result, TOOL_RESULT_CHARS) }));
      return json(read);
    },
    // Same turn lock as a typed message: a busy thread queues or steers it. `from`: the sending thread.
    "POST /sessions/{session}/messages": async (request, params) => {
      const { body, text } = await brief(request);
      const session = sessionParam(params);
      return json(await connected(hub).send(session, text, [], or(get(body, "from"), null)));
    },
    "POST /sessions/{session}/stop": async (_request, params) => {
      const session = sessionParam(params);
      return json(await connected(hub).interrupt(session));
    },
    "POST /sessions/{session}/handoff": async (_request, params) => {
      const live = connected(hub);
      return json(await live.adopt(sessionParam(params)));
    },
    "POST /sessions/{session}/group": groups.setGroup,
    "POST /sessions/{session}/meta": groups.setThreadMeta,
    "GET /sessions/{session}/prs": async (_request, params) => json(await refs.prsForSession(store, sessionParam(params))),
    "POST /sessions/{session}/prs": async (request, params) => {
      const session = sessionParam(params);
      const raw = await readJson(request);
      const [repo, number, url] = parsePrRef(raw);
      const body = object(raw);
      const clean = (key: string, fallback = "") => pyStrip(pyStr(or(get(body, key), fallback)));
      const chat = await refs.toChat(session);
      const attached = store.attachSessionPr(chat ?? session, {
        repo, number: number as number, url, title: clean("title"), branch: clean("branch"), base: clean("base"), state: pyLower(clean("state", "open")),
      });
      await hub.broadcast({ kind: "prs.changed" });
      const live = chat ? ((await refs.toSession(chat)) ?? session) : session;
      return json(attached.session === live ? attached : { ...attached, session: live });
    },
    "DELETE /sessions/{session}/prs/{owner}/{repo}/{number}": async (_request, params) => {
      const session = sessionParam(params);
      const [repo, number] = parsePrRef({ repo: `${params.owner}/${params.repo}`, number: params.number });
      const chat = await refs.toChat(session);
      const removedChat = chat ? store.detachSessionPr(chat, repo, number as number) : false;
      const removedLegacy = !chat || chat !== session ? store.detachSessionPr(session, repo, number as number) : false;
      const removed = removedChat || removedLegacy;
      if (removed) await hub.broadcast({ kind: "prs.changed" });
      return json({ removed, session, pr: `${repo}#${number}` });
    },
    "GET /groups": groups.groups,
    "POST /groups": groups.createGroup,
    "GET /groups/{group}": groups.groupOverview,
    "GET /groups/{group}/overview": groups.groupOverview,
    "POST /groups/{group}/spawn": groups.groupSpawn,
    "POST /groups/{group}/broadcast": groups.groupBroadcast,
    "POST /groups/{group}/archive-idle": groups.groupArchiveIdle,
    "POST /groups/{group}": groups.updateGroup,
    "POST /groups/{group}/remove": groups.deleteGroup,
  };
}

const isValueError = (error: unknown) =>
  error instanceof PyValueError || error instanceof TranscriptValueError
  || (error instanceof StoreError && error.badRequest) || (error instanceof PyError && error.type === "ValueError");

/** `LocalAPI.local_app`: the loopback app, behind its token guard. */
export function localApp(token: string, deps: LocalDeps) {
  const routes = sessionRoutes(deps);
  if (deps.gateway) routes["GET /gateway"] = deps.gateway;
  const table = compile(routes);
  const expected = `Bearer ${token}`;
  return async (request: Request) => {
    if ((request.headers.get("Authorization") ?? "") !== expected) return json({ error: "bad token" }, 401);
    const safePath = unquotePath(new URL(request.url).pathname, true);
    const route = find(table, request.method, safePath);
    if (!route) {
      const answer = unrouted(table, safePath);
      // Bun writes no Date on a HEAD answer; aiohttp writes one on every answer.
      if (request.method === "HEAD") answer.headers.set("Date", new Date().toUTCString());
      return answer;
    }
    try {
      return await route.handler(request, route.params);
    } catch (error) {
      if (error instanceof HttpError) return error.response;
      if (isValueError(error)) return json({ error: (error as Error).message }, 400);
      if (error instanceof LinkConnectionError) return json({ error: "Nako is offline right now" }, 503);
      return serverError(request);
    }
  };
}
