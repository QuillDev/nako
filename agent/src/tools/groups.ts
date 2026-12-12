/**
 * Portal chat group tools: named, colored sets of portal chats in the sidebar.
 * Talks to the portal server's loopback HTTP API (`<portalDir>/local-url` + `local-token`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SessionStore } from "../db/sessions.ts";
import { readTaskOrigin, writeTaskOrigin } from "../portal/task-origin.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const COLORS = ["blue", "green", "yellow", "orange", "red", "teal", "purple", "grey"] as const;
const TASK_STATES = ["working", "needs_you", "waiting", "idle", "done"] as const;

export type PortalApiCall = (method: string, path: string, body?: unknown) => Promise<unknown>;

export function makePortalCaller(portalDir: string): PortalApiCall {
  return async (method, path, body) => {
    const urlPath = join(portalDir, "local-url");
    const tokenPath = join(portalDir, "local-token");
    if (!existsSync(urlPath) || !existsSync(tokenPath)) {
      throw new Error(`Portal loopback API isn't configured (${urlPath} missing)`);
    }
    const base = readFileSync(urlPath, "utf8").trim().replace(/\/$/, "");
    const token = readFileSync(tokenPath, "utf8").trim();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Portal API ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as unknown) : { ok: true };
  };
}

function q(value: string): string {
  return encodeURIComponent(value);
}

function resolveSessions(sessions: string[] | undefined, current: string): string[] {
  const list = sessions && sessions.length > 0 ? sessions : current ? [current] : [];
  if (list.length === 0) throw new Error("Say which chats (session ids)");
  return list;
}

async function followUpThread(
  call: PortalApiCall,
  sessions: SessionStore | undefined,
  opts: { to: string; brief: string; from?: string; replyTo?: string; rules?: string },
): Promise<{ session_id: string }> {
  const target = (await sessions?.liveSession(opts.to))?.id ?? opts.to;
  // A thread already working for another request is a different task: don't steer it with this one.
  const owned = sessions ? await readTaskOrigin(sessions, target) : null;
  if (opts.replyTo && owned && owned.replyTo !== opts.replyTo) {
    throw new Error(`Thread ${target} works for ${owned.replyTo}, not ${opts.replyTo}; start a new thread for this request`);
  }
  await call("POST", `/sessions/${q(target)}/messages`, { text: opts.brief, from: opts.from });
  if (opts.replyTo && sessions) await writeTaskOrigin(sessions, target, { replyTo: opts.replyTo, rules: opts.rules ?? owned?.rules });
  return { session_id: target };
}

async function shouldArchiveSpawn(
  sessions: SessionStore | undefined,
  opts: { platform?: string; from?: string; replyTo?: string; title?: string; brief: string },
): Promise<boolean> {
  if (opts.platform === "slack" || opts.replyTo?.startsWith("slack:")) return true;
  if (/\b(re-?)?review/.test(`${opts.title ?? ""}\n${opts.brief.slice(0, 400)}`.toLowerCase())) return true;
  if (!opts.from || !sessions) return false;
  const caller = await sessions.getSession(opts.from);
  if (caller?.archived) return true;
  const origin = await readTaskOrigin(sessions, opts.from);
  return Boolean(origin?.replyTo.startsWith("slack:"));
}

export function createGroupTools(deps: { portalDir: string; call?: PortalApiCall; sessions?: SessionStore }): RegisteredTool[] {
  const call = deps.call ?? makePortalCaller(deps.portalDir);

  return [
    defineTool({
      name: "preset_manage",
      description: "List, create, edit or remove this profile's named presets. Instructions are Markdown. For edit, supply the preset name or ID and only the fields to change. Does not switch the current chat.",
      deferred: true,
      parameters: z.object({ action: z.enum(["list", "create", "edit", "remove"]), preset: z.string().optional(), name: z.string().optional(), icon: z.string().optional(), instructions: z.string().max(16000).optional(), pick: z.object({ provider: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), speed: z.string().optional() }).optional() }),
      execute: async (args, ctx) => call(args.action === "list" ? "GET" : "POST", `/profiles/${q(ctx.profileName)}/presets`, args.action === "list" ? undefined : args),
    }),
    defineTool({
      name: "group_list",
      description: "List the chat groups in the portal sidebar with id, name, color, lead_session, goal, counts and chats.",
      deferred: true,
      parameters: z.object({}),
      execute: async (_args, ctx) => ({ groups: await call("GET", "/groups"), this_chat: ctx.sessionId }),
    }),
    defineTool({
      name: "group_overview",
      description: "Inspect a chat group's live progress: lead chat, child/worker thread states, summaries, and extracted artifacts.",
      deferred: true,
      parameters: z.object({ group: z.string().min(1) }),
      execute: async ({ group }) => call("GET", `/groups/${q(group)}`),
    }),
    defineTool({
      name: "group_create",
      description: "Create a chat group in the portal sidebar, optionally with a lead_session and shared goal.",
      deferred: true,
      parameters: z.object({
        name: z.string().min(1),
        color: z.enum(COLORS).optional(),
        lead_session: z.string().nullable().optional(),
        goal: z.string().optional(),
      }),
      execute: async (args) => call("POST", "/groups", args),
    }),
    defineTool({
      name: "group_update",
      description: "Rename a chat group, change its color, set/clear its lead_session, or set/clear its shared goal.",
      deferred: true,
      parameters: z.object({
        group: z.string().min(1),
        name: z.string().optional(),
        color: z.enum(COLORS).optional(),
        lead_session: z.string().nullable().optional(),
        goal: z.string().optional(),
      }),
      execute: async ({ group, ...body }) => call("POST", `/groups/${q(group)}`, body),
    }),
    defineTool({
      name: "group_thread_update",
      description:
        "Update a portal thread's explicit task_state, short summary, or attached artifact links shown in its group overview. 'working' is transient and only shows while a turn is live; use 'waiting' for background waits like CI and 'needs_you', 'done', or 'idle' for handoff states.",
      deferred: true,
      parameters: z.object({
        session: z.string().optional(),
        task_state: z.enum(TASK_STATES).nullable().optional(),
        summary: z.string().nullable().optional(),
        links: z
          .array(
            z.object({
              label: z.string(),
              url: z.string(),
              kind: z.enum(["pr", "preview", "branch", "link"]).optional(),
            }),
          )
          .optional(),
      }),
      execute: async ({ session, ...body }, ctx) => {
        const id = session || ctx.sessionId;
        if (!id) throw new Error("Say which chat (session id)");
        return call("POST", `/sessions/${q(id)}/meta`, body);
      },
    }),
    defineTool({
      name: "group_delete",
      description: "Delete a chat group. Its chats stay; they just show ungrouped again.",
      deferred: true,
      parameters: z.object({ group: z.string().min(1) }),
      execute: async ({ group }) => ({
        deleted: await call("POST", `/groups/${q(group)}/remove`, {}),
        note: "its chats are kept, just ungrouped",
      }),
    }),
    defineTool({
      name: "group_add",
      description: "Put portal chats in a group, moving each out of any group it was in.",
      deferred: true,
      parameters: z.object({
        group: z.string().min(1),
        sessions: z.array(z.string()).optional(),
        create: z.boolean().optional(),
        color: z.enum(COLORS).optional(),
        lead_session: z.string().nullable().optional(),
        goal: z.string().optional(),
      }),
      execute: async (args, ctx) => {
        if (args.create) {
          const known = (await call("GET", "/groups")) as Array<{ id: string; name: string }>;
          const lower = args.group.toLowerCase();
          if (!known.some((g) => g.id === args.group || g.name.toLowerCase() === lower)) {
            await call("POST", "/groups", {
              name: args.group,
              ...(args.color ? { color: args.color } : {}),
              ...(args.goal !== undefined ? { goal: args.goal } : {}),
              ...(args.lead_session !== undefined ? { lead_session: args.lead_session } : {}),
            });
          }
        }
        const added = [];
        for (const s of resolveSessions(args.sessions, ctx.sessionId)) {
          added.push(await call("POST", `/sessions/${q(s)}/group`, { group: args.group }));
        }
        return { added };
      },
    }),
    defineTool({
      name: "spawn_thread",
      description:
        "Start a working portal thread that runs the brief as its first turn using a required named preset, or with `to` send a follow-up to an existing thread (queues or steers it if busy). Use this to spin up, delegate to or nudge another thread; send_message only posts. Returns session_id.",
      deferred: true,
      parameters: z.object({
        brief: z.string().min(1),
        preset: z.string().trim().min(1).optional(),
        title: z.string().optional(),
        cwd: z.string().optional(),
        to: z.string().optional(),
        archived: z.boolean().optional(),
        reply_to: z.string().regex(/^(slack|discord|portal):\S+$/).optional()
          .describe("The chat the request came from, e.g. slack:<channel>:<thread_ts>. Kept with the thread across handoffs; it is asked to post questions, blockers and results there."),
        rules: z.string().max(4000).optional()
          .describe("Standing rules from the requester, word for word (approvals, review holds, where to ask). Replaces earlier rules for the same request; never put secrets here."),
      }),
      execute: async ({ brief, preset, title, cwd, to, archived, reply_to, rules }, ctx) => {
        const from = ctx.sessionId || undefined;
        if (to) return followUpThread(call, deps.sessions, { to, brief, from, replyTo: reply_to, rules });
        if (!preset) throw new Error("Choose a preset for the new thread");
        // Quill's rule: review threads, Slack-backed threads, and sub-threads from archived threads start archived.
        const archive = archived ?? (await shouldArchiveSpawn(deps.sessions, { platform: ctx.platform, from, replyTo: reply_to, title, brief }));
        const started = (await call("POST", "/sessions", { text: brief, preset, profile: ctx.profileName, title, cwd, yolo: true, archived: archive, from })) as { session?: string };
        if (!started.session) throw new Error("Portal returned no session id");
        if (reply_to && deps.sessions) await writeTaskOrigin(deps.sessions, started.session, { replyTo: reply_to, rules });
        return { session_id: started.session };
      },
    }),
    defineTool({
      name: "group_remove",
      description: "Take portal chats out of their group.",
      deferred: true,
      parameters: z.object({ sessions: z.array(z.string()).optional() }),
      execute: async (args, ctx) => {
        const removed = [];
        for (const s of resolveSessions(args.sessions, ctx.sessionId)) {
          removed.push(await call("POST", `/sessions/${q(s)}/group`, { group: null }));
        }
        return { removed };
      },
    }),
  ];
}
