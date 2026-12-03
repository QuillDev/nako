/** Runs hub scenarios through the port the way driver.py runs them through Python's Hub. */
import { pyJson } from "../../store/python.ts";
import { PyValueError } from "../../pyjson.ts";
import { PyFloat } from "../../store/python.ts";
import type { ChatStatus, Frame, HubClient, HubRequest, LiveMessage, LiveTool, QueuedMessage, Upload } from "../api.ts";
import { forApp, openedMessages } from "../../transcript/transcript.ts";
import { Hub } from "../hub.ts";

export type Step =
  | { op: "join"; client: string; mode?: "broken" | "stuck" }
  | { op: "leave" | "look" | "watch"; client: string; session?: string | null; looking?: boolean }
  | { op: "status"; session: string; status: ChatStatus; archived?: boolean | null }
  | { op: "broadcast"; frame: Frame }
  | { op: "notify"; session: string; title: string; text: string }
  | { op: "archive"; session: string; archived: boolean }
  | { op: "call"; method: string; args?: unknown[]; files?: [string, number][] }
  | { op: "gather"; calls: { method: string; args?: unknown[] }[] }
  | { op: "tick"; seconds: number }
  | { op: "world"; key: string; value: unknown }
  | { op: "set"; name: "signOffOn" | "connected"; value: unknown };
type Thread = { title?: unknown; messages?: unknown; source?: unknown } | null;
export type World = {
  sessions?: unknown[]; archived_sessions?: unknown[]; threads?: Record<string, Thread>; chats?: Record<string, unknown>;
  titles_of?: Record<string, unknown>; sessions_of?: Record<string, unknown>; processes?: unknown[]; sign_off?: unknown; sign_off_error?: boolean;
  session_model?: unknown; set_model_result?: unknown; acks?: unknown[]; answers?: Record<string, unknown>;
};
type Progress = Record<string, { messages: Record<string, LiveMessage>; tools: Record<string, LiveTool> }>;
export type Seed = { turn_sessions?: Record<string, [string, number]>; command_turns?: string[]; running?: string[]; unread?: string[]; inboxes?: string[] | null; connected?: boolean; titles?: Record<string, unknown>; queued?: Record<string, QueuedMessage[]>; progress?: Progress; requests?: Record<string, HubRequest> };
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
    running: [...hub.running].sort(),
    queued: hub.queued,
    progress: Object.fromEntries(sortedBy([...hub.progress], ([s]) => s).map(([s, p]) => [s, { messages: [...p.messages], tools: [...p.tools] }])),
    turn_sessions: Object.fromEntries(sortedBy([...hub.turnSessions], ([c]) => c).map(([c, v]) => [c, [v[0], new PyFloat(v[1])]])),
    command_turns: [...hub.commandTurns].sort(),
    last_text: hub.lastText,
    inboxes: hub.inboxes === null ? null : [...hub.inboxes].sort(),
  };
}

export async function runScenario(scenario: Scenario) {
  const calls: unknown[] = [], alerts: unknown[] = [], errors: unknown[] = [], states: unknown[] = [];
  const frames: Record<string, string[]> = {};
  const archived = new Map(Object.entries(scenario.archived ?? {}));
  const world: World = structuredClone(scenario.world ?? {});
  const copy = (value: unknown) => (value === undefined ? null : structuredClone(value));
  // These scripted chats fit on a page. Return the projection from the gateway side.
  function transcript(session: string, results: boolean) {
    const thread = world.threads?.[session];
    if (!thread) return null;
    const raw = thread.messages as Record<string, unknown>[];
    const stamps = raw.flatMap(m => typeof m.timestamp === "number" ? [m.timestamp] : []);
    const listed = (world.sessions as Record<string, unknown>[] | undefined)?.find(row => row.id === session);
    const shown = openedMessages(raw, { posts: (listed?.chat_id ?? world.chats?.[session]) === "inbox", results });
    return { ...thread, messages: results ? shown : shown.map(forApp), cursor: 0, last_active: stamps.length ? Math.max(...stamps) : null };
  }
  const backend: Record<string, (...args: any[]) => unknown> = {
    is_archived: (session: string) => archived.get(session) ?? false,
    sessions: () => copy(world.sessions ?? []),
    archived_sessions: () => copy(world.archived_sessions ?? []),
    search_sessions: (query: unknown) => [{ id: "found", query }],
    thread_page: (session: string) => transcript(session, false),
    thread_status: (session: string) => transcript(session, true),
    last_reply: (session: string) => {
      const last = (world.threads?.[session]?.messages as Record<string, unknown>[] | undefined)?.at(-1);
      return last?.role === "assistant" ? last.text : "";
    },
    chat_of: (session: string) => world.chats?.[session] ?? null,
    set_archived: () => null,
    set_title: (session: string, title: unknown) => {
      const thread = world.threads?.[session];
      if (thread) thread.title = title;
      return null;
    },
    set_pinned: () => null,
    set_yolo: () => null,
    title_of: (session: string) => world.titles_of?.[session] ?? null,
    session_of: (chat: string) => world.sessions_of?.[chat] ?? null,
    commands: () => [{ name: "/status" }],
    processes: () => copy(world.processes ?? []),
    process_log: () => ({ lines: ["x"], total_chars: 1 }),
    sign_off: () => {
      if (world.sign_off_error) throw new Error("no model");
      return world.sign_off ?? null;
    },
    models: () => [{ provider: "acme", models: ["m1"] }],
    session_model: () => copy(world.session_model),
    set_session_model: () => copy(world.set_model_result ?? {}),
    new_thread: (chat: string) => {
      const session = `new-${chat}`;
      (world.chats ??= {})[session] = chat;
      return session;
    },
    adopt: (_chat: string, session: string) => `adopted-${session}`,
    inbound: () => (world.acks?.length ? world.acks.shift() : null),
    resolve: () => null,
  };
  // Any other call (secrets, providers, MCP): answered from world.answers, as driver.py does.
  const answer = (method: string) => backend[method] ?? (() => copy(world.answers?.[method] ?? null));
  // The call as driver.py records it: files by name and size, trailing ids only when given.
  const recorded = (method: string, args: unknown[]) => {
    if (method === "new_thread" && args.length === 3 && args[2] === undefined) return [method, ...args.slice(0, 2)];
    if (method !== "inbound") return [method, ...args];
    const [chat, text, files, clientId, sender] = args as [unknown, unknown, Upload[], unknown, unknown];
    const shown = files.map((f) => [f.filename, f.data.length]);
    const tail = args.length > 3 ? (sender !== undefined ? [clientId, sender] : [clientId]) : [];
    return [method, chat, text, shown, ...tail];
  };
  let now = 1764633600.5, mono = 1000.0, ids = 0;
  const hub = new Hub(async (method, ...args) => {
    calls.push(recorded(method, args));
    const result = answer(method)(...args);
    await Promise.resolve();
    return result;
  }, {
    alert: (s, t, x) => alerts.push([s, t, x]), sendTimeout: scenario.send_timeout ?? 0.05, warn: () => {},
    now: () => now, monotonic: () => mono, uuid: () => (++ids).toString(16).padStart(32, "0"), mirrorSettle: 0,
  });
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
        case "call": {
          if (step.method === "open") {
            const [session, withTools] = step.args ?? [];
            results.push(withTools ? await hub.threadStatus(String(session), 50, 50) : await hub.openPage(String(session), null, null));
            break;
          }
          let args = step.args ?? [];
          if (step.files) args = [args[0], args[1], step.files.map(([filename, size]) => ({ filename, data: new Uint8Array(size).fill(120) })), ...args.slice(2)];
          results.push(await (hub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[step.method]!(...args));
          break;
        }
        case "gather": {
          const target = hub as unknown as Record<string, (...args: unknown[]) => unknown>;
          results.push(await Promise.all(step.calls.map(async (call) => target[call.method]!(...(call.args ?? []))) ));
          break;
        }
        case "tick": mono += step.seconds; now += step.seconds; break;
        case "world": (world as Record<string, unknown>)[step.key] = structuredClone(step.value); break;
        case "set": (hub as unknown as Record<string, unknown>)[step.name] = step.value; break;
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
  for (const [c, v] of Object.entries(given.turn_sessions ?? {})) hub.turnSessions.set(c, v);
  for (const c of given.command_turns ?? []) hub.commandTurns.add(c);
  for (const s of given.unread ?? []) hub.unread.add(s);
  if (given.inboxes !== undefined) hub.inboxes = given.inboxes === null ? null : new Set(given.inboxes);
  if (given.connected !== undefined) hub.connected = given.connected;
  for (const [s, title] of Object.entries(given.titles ?? {})) hub.titles.set(s, title);
  for (const [s, items] of Object.entries(given.queued ?? {})) hub.queued.set(s, items);
  for (const [s, p] of Object.entries(given.progress ?? {})) hub.progress.set(s, { messages: new Map(Object.entries(p.messages)), tools: new Map(Object.entries(p.tools)) });
  for (const [id, request] of Object.entries(given.requests ?? {})) hub.requests.set(id, request);
  for (const [s, status] of Object.entries(scenario.statuses ?? {})) hub.status.set(s, status);
}
