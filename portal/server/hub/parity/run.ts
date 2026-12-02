/** Runs hub scenarios through the port the way driver.py runs them through Python's Hub. */
import { pyJson } from "../../store/python.ts";
import { PyValueError } from "../../pyjson.ts";
import type { ChatStatus, Frame, HubClient, HubRequest, LiveMessage, LiveTool, QueuedMessage } from "../api.ts";
import { Hub } from "../hub.ts";

export type Step =
  | { op: "join"; client: string; mode?: "broken" | "stuck" }
  | { op: "leave" | "look" | "watch"; client: string; session?: string | null; looking?: boolean }
  | { op: "status"; session: string; status: ChatStatus; archived?: boolean | null }
  | { op: "broadcast"; frame: Frame }
  | { op: "notify"; session: string; title: string; text: string }
  | { op: "archive"; session: string; archived: boolean }
  | { op: "call"; method: string; args?: unknown[] };
type Thread = { title?: unknown; messages?: unknown; source?: unknown } | null;
export type World = { sessions?: unknown[]; archived_sessions?: unknown[]; threads?: Record<string, Thread>; chats?: Record<string, unknown> };
type Progress = Record<string, { messages: Record<string, LiveMessage>; tools: Record<string, LiveTool> }>;
export type Seed = { running?: string[]; unread?: string[]; inboxes?: string[] | null; connected?: boolean; titles?: Record<string, unknown>; queued?: Record<string, QueuedMessage[]>; progress?: Progress; requests?: Record<string, HubRequest> };
export type Scenario = { name: string; send_timeout?: number; archived?: Record<string, boolean>; world?: World; hub?: Seed; statuses?: Record<string, ChatStatus>; steps: Step[] };

class Client implements HubClient {
  constructor(readonly frames: string[], readonly mode: string | undefined) {}
  async sendText(raw: string) {
    if (this.mode === "broken") throw new Error("gone");
    if (this.mode === "stuck") await new Promise((resolve) => setTimeout(resolve, 3_600_000).unref());
    await Promise.resolve();
    this.frames.push(raw);
  }
}

async function drain(hub: Hub) {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!hub.tasks.size) break;
    await Promise.allSettled([...hub.tasks]);
  }
}

const sortedBy = <T>(items: T[], key: (item: T) => string) => [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

function state(hub: Hub, names: Map<HubClient, string>) {
  const name = (client: HubClient) => names.get(client)!;
  const sessions = [...new Set([...hub.status.keys(), ...hub.viewing.values()])].sort();
  return {
    clients: [...hub.clients].map(name).sort(),
    subscribers: Object.fromEntries(sortedBy([...hub.subscribers], ([s]) => s).map(([s, w]) => [s, [...w].map(name).sort()])),
    viewing: Object.fromEntries(sortedBy([...hub.viewing], ([c]) => name(c)).map(([c, s]) => [name(c), s])),
    looking: [...hub.looking].map(name).sort(),
    status: hub.status,
    unread: [...hub.unread].sort(),
    sticker: hub.sticker(),
    status_frames: hub.statusFrames(),
    seen: Object.fromEntries(sessions.map((s) => [s, hub.seen(s)])),
    titles: hub.titles,
    inboxes: hub.inboxes === null ? null : [...hub.inboxes].sort(),
  };
}

export async function runScenario(scenario: Scenario) {
  const calls: unknown[] = [], alerts: unknown[] = [], errors: unknown[] = [], states: unknown[] = [];
  const frames: Record<string, string[]> = {};
  const archived = new Map(Object.entries(scenario.archived ?? {}));
  const world: World = structuredClone(scenario.world ?? {});
  const copy = (value: unknown) => (value === undefined ? null : structuredClone(value));
  const backend: Record<string, (...args: any[]) => unknown> = {
    is_archived: (session: string) => archived.get(session) ?? false,
    sessions: () => copy(world.sessions ?? []),
    archived_sessions: () => copy(world.archived_sessions ?? []),
    search_sessions: (query: unknown) => [{ id: "found", query }],
    thread: (session: string) => copy(world.threads?.[session]),
    chat_of: (session: string) => world.chats?.[session] ?? null,
    set_archived: () => null,
    set_title: (session: string, title: unknown) => {
      const thread = world.threads?.[session];
      if (thread) thread.title = title;
      return null;
    },
    set_pinned: () => null,
  };
  const hub = new Hub(async (method, ...args) => {
    calls.push([method, ...args]);
    return backend[method]!(...args);
  }, { alert: (s, t, x) => alerts.push([s, t, x]), sendTimeout: scenario.send_timeout ?? 0.05, warn: () => {} });
  seed(hub, scenario);
  const results: unknown[] = [];
  const clients = new Map<string, Client>(), names = new Map<HubClient, string>();
  for (const step of scenario.steps) {
    try {
      switch (step.op) {
        case "join": {
          const client = new Client((frames[step.client] ??= []), step.mode);
          clients.set(step.client, client);
          names.set(client, step.client);
          hub.join(client);
          break;
        }
        case "leave": hub.leave(clients.get(step.client)!); break;
        case "watch": hub.watch(clients.get(step.client)!, step.session ?? null); break;
        case "look": hub.look(clients.get(step.client)!, step.looking!); break;
        case "status": await hub.setStatus(step.session, step.status, step.archived ?? null); break;
        case "broadcast": await hub.broadcast(step.frame); break;
        case "notify": hub.notify(step.session, step.title, step.text); break;
        case "archive": archived.set(step.session, step.archived); break;
        case "call": results.push(await (hub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[step.method]!(...(step.args ?? []))); break;
      }
    } catch (error) {
      errors.push(error instanceof PyValueError ? [step.op, "ValueError", error.message] : [step.op, "crash", ""]);
    }
    await drain(hub);
    states.push(state(hub, names));
  }
  return pyJson({ frames, calls, alerts, states, errors, results });
}

/** The hub's state before the first step, as driver.py sets it on Python's Hub. */
function seed(hub: Hub, scenario: Scenario) {
  const given = scenario.hub ?? {};
  for (const s of given.running ?? []) hub.running.add(s);
  for (const s of given.unread ?? []) hub.unread.add(s);
  if (given.inboxes !== undefined) hub.inboxes = given.inboxes === null ? null : new Set(given.inboxes);
  if (given.connected !== undefined) hub.connected = given.connected;
  for (const [s, title] of Object.entries(given.titles ?? {})) hub.titles.set(s, title);
  for (const [s, items] of Object.entries(given.queued ?? {})) hub.queued.set(s, items);
  for (const [s, p] of Object.entries(given.progress ?? {})) hub.progress.set(s, { messages: new Map(Object.entries(p.messages)), tools: new Map(Object.entries(p.tools)) });
  for (const [id, request] of Object.entries(given.requests ?? {})) hub.requests.set(id, request);
  for (const [s, status] of Object.entries(scenario.statuses ?? {})) hub.status.set(s, status);
}
