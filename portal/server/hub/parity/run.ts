/** Runs hub scenarios through the port the way driver.py runs them through Python's Hub. */
import { pyJson } from "../../store/python.ts";
import type { ChatStatus, Frame, HubClient } from "../api.ts";
import { Hub } from "../hub.ts";

export type Step =
  | { op: "join"; client: string; mode?: "broken" | "stuck" }
  | { op: "leave" | "look" | "watch"; client: string; session?: string | null; looking?: boolean }
  | { op: "status"; session: string; status: ChatStatus; archived?: boolean | null }
  | { op: "broadcast"; frame: Frame }
  | { op: "notify"; session: string; title: string; text: string }
  | { op: "archive"; session: string; archived: boolean };
export type Scenario = { name: string; send_timeout?: number; archived?: Record<string, boolean>; steps: Step[] };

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
  };
}

export async function runScenario(scenario: Scenario) {
  const calls: unknown[] = [], alerts: unknown[] = [], errors: unknown[] = [], states: unknown[] = [];
  const frames: Record<string, string[]> = {};
  const archived = new Map(Object.entries(scenario.archived ?? {}));
  const hub = new Hub(async (method, ...args) => {
    calls.push([method, ...args]);
    return archived.get(args[0] as string) ?? false;
  }, { alert: (s, t, x) => alerts.push([s, t, x]), sendTimeout: scenario.send_timeout ?? 0.05, warn: () => {} });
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
      }
    } catch (error) {
      errors.push([step.op, (error as Error).name, (error as Error).message]);
    }
    await drain(hub);
    states.push(state(hub, names));
  }
  return pyJson({ frames, calls, alerts, states, errors });
}
