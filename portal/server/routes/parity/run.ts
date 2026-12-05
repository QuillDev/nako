/** The Bun half of the group and loopback parity check: runs the same cases as driver.py through
 * routes/groups.ts and routes/local.ts with the same scripted hub, and prints each step the way
 * driver.py does (Python's json.dumps text), so the two compare as strings. */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LinkConnectionError } from "../../../../agent/src/transports/portal-peer.ts";
import { chatRefsForHub } from "../../chat-refs.ts";
import type { Hub } from "../../hub/api.ts";
import { GroupInspector } from "../../overview/overview.ts";
import { PyValueError } from "../../pyjson.ts";
import { portal, portalOrigin, requireLogin } from "../../reply.ts";
import { pyJson } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { groupHandlers, groupRoutes } from "../groups.ts";
import { localApp } from "../local.ts";

export const ORIGIN = "https://portal.example.test";
const HOST = "portal.example.test";
const TOKEN = "parity-local-token";
const LOGIN = "parity-login";
const NOW = 1764633600.25;
const SKIPPED = new Set(["date", "server", "content-length"]);

type Row = Record<string, unknown>;
export type HubState = {
  connected?: boolean; status?: Record<string, string>; running?: string[]; requests?: Record<string, Row>;
  sessions?: Row[]; archived?: Row[]; chats?: Record<string, string | null>; opened?: Record<string, Row>;
  fail_send?: Record<string, string>; fail_create?: string; fail_adopt?: string; create_chat?: boolean;
};
export type Step =
  | { hub: HubState }
  | { method: string; path: string; body?: string; app?: "public" | "local"; origin?: string | null; cookie?: boolean; token?: string | null };
export type Case = { name: string; steps: Step[]; hub?: HubState; inspector?: boolean; state_sql?: string; read_only?: boolean };

const clone = <T>(value: T): T => structuredClone(value);

/** driver.py's FakeHub, method for method. */
class FakeHub {
  log: unknown[] = [];
  created = 0;
  chats = new Map<string, unknown>();
  state: HubState = {};
  connected = true;
  status = new Map<string, string>();
  running = new Set<string>();
  requests = new Map<string, Row>();
  backend = async (method: string, ...args: unknown[]) => {
    if (method === "chat_of") {
      this.log.push(["backend.chat_of", args[0]]);
      return this.chats.get(args[0] as string) ?? null;
    }
    if (method === "chats_of") {
      const out: Record<string, string> = {};
      for (const sid of args[0] as string[]) {
        const chat = this.chats.get(sid);
        if (typeof chat === "string" && chat) out[sid] = chat;
      }
      return out;
    }
    if (method === "sessions_of") {
      const wanted = new Set(args[0] as string[]);
      const out: Record<string, string> = {};
      for (const [sid, chat] of this.chats) {
        if (typeof chat === "string" && wanted.has(chat)) out[chat] = sid;
      }
      return out;
    }
    if (method === "archived_sessions") {
      this.log.push(["backend.archived_sessions"]);
      return clone(this.state.archived ?? []);
    }
    throw new Error(`no backend ${method}`);
  };

  constructor(state: HubState) {
    this.apply(state);
  }

  apply(state: HubState) {
    Object.assign(this.state, clone(state));
    const s = this.state;
    this.connected = s.connected ?? true;
    this.status = new Map(Object.entries(s.status ?? {}));
    this.running = new Set(s.running ?? []);
    this.requests = new Map(Object.entries(s.requests ?? {}));
    for (const row of s.sessions ?? []) this.chats.set(row.id as string, row.chat ?? null);
    for (const row of s.archived ?? []) this.chats.set(row.id as string, row.chat_id ?? null);
    for (const [k, v] of Object.entries(s.chats ?? {})) this.chats.set(k, v);
  }

  async sessions() {
    this.log.push(["sessions"]);
    return clone(this.state.sessions ?? []);
  }

  async create(text: unknown, files: unknown[] = [], title: unknown = null, cwd: unknown = null, yolo = false, archived = false, sender: unknown = null, model: unknown = null) {
    this.log.push(["create", text, [...files], title ?? null, cwd ?? null, yolo, archived, sender ?? null, model]);
    if (this.state.fail_create) throw new PyValueError(this.state.fail_create);
    this.created++;
    const session = `20261202_000000_${this.created.toString(16).padStart(6, "0")}`;
    if (this.state.create_chat ?? true) this.chats.set(session, `chat-${session}`);
    return { session, status: "started", id: `msg-${this.created}` };
  }

  async send(session: string, text: unknown, files: unknown[] = [], sender: unknown = null) {
    this.log.push(["send", session, text, [...files], sender ?? null]);
    const failure = this.state.fail_send?.[session];
    if (failure === "offline") throw new LinkConnectionError("Nako is offline");
    if (failure) throw new PyValueError(failure);
    return { status: "sent" };
  }

  async archive(session: string, archived = true) {
    this.log.push(["archive", session, archived]);
    return { ok: true };
  }

  async interrupt(session: string) {
    this.log.push(["interrupt", session]);
    return { ok: true };
  }

  async adopt(session: string) {
    this.log.push(["adopt", session]);
    if (this.state.fail_adopt) throw new PyValueError(this.state.fail_adopt);
    return { session };
  }

  async threadStatus(session: string, last: number, tools: number) {
    this.log.push(["threadStatus", session, last, tools]);
    const opened = this.state.opened?.[session];
    if (opened === undefined) throw new PyValueError("No such chat");
    return clone(opened);
  }

  async broadcast(message: unknown) {
    this.log.push(["broadcast", message]);
  }
}

function request(step: Exclude<Step, { hub: HubState }>) {
  const headers: Record<string, string> = { Host: HOST };
  if ((step.app ?? "public") === "public") {
    const origin = step.origin === undefined ? ORIGIN : step.origin;
    if (origin) headers.Origin = origin;
    if (step.cookie ?? true) headers.Cookie = `__Host-portal=${LOGIN}`;
  } else {
    const token = step.token === undefined ? TOKEN : step.token;
    if (token !== null) headers.Authorization = `Bearer ${token}`;
  }
  if (step.body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`http://127.0.0.1${step.path}`, { method: step.method, headers, body: step.body });
}

/** Give the Bun handlers the same starting databases as driver.py setup. */
export function setupCase(c: Case, where: string) {
  const passkey = new TextEncoder().encode("parity-passkey");
  const store = new Store(join(where, "data/portal.db"), { clock: () => NOW, tokenUrlsafe: () => LOGIN });
  try {
    store.addCredential(passkey, new TextEncoder().encode("key"), 0, "phone");
    store.startLogin(passkey);
  } finally {
    store.close();
  }
  if (c.state_sql !== undefined) {
    mkdirSync(join(where, "home"));
    using db = new Database(join(where, "home/state.db"));
    db.exec(c.state_sql);
  }
}

/** Read back the same tables and full rows as driver.py dump, in its column and row order. */
export function dumpCase(where: string) {
  using db = new Database(join(where, "data/portal.db"), { readonly: true });
  const tables = ["chat_groups", "chat_group_members", "chat_thread_meta", "session_prs"];
  return pyJson(Object.fromEntries(tables.map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).values()])));
}

/** Every step's line for one case, its files at `where` (laid out by setupCase). */
export async function runCase(index: number, c: Case, where: string): Promise<string[]> {
  let hex = 0;
  const store = new Store(`${where}/data/portal.db`, { clock: () => NOW, tokenHex: (n) => (++hex).toString(16).padStart(n * 2, "0") });
  const hub = new FakeHub(c.hub ?? {});
  const chatRefs = chatRefsForHub(hub as unknown as Hub);
  const inspector = c.inspector ? new GroupInspector(`${where}/home`, { previewHosts: ["example.test"], ownHosts: [HOST], clock: () => NOW }) : null;
  const handlers = groupHandlers({ store, hub: hub as unknown as Hub, inspector, chatRefs, readOnly: c.read_only ?? false, clock: () => NOW });
  const origin = portalOrigin(ORIGIN);
  const apps = {
    public: portal(origin, groupRoutes(handlers, (r) => requireLogin(store, r, "__Host-portal"))),
    local: localApp(TOKEN, { store, hub: hub as unknown as Hub, groups: handlers, chatRefs }),
  };
  const out: string[] = [];
  try {
    for (const [i, step] of c.steps.entries()) {
      if ("hub" in step) {
        hub.apply(step.hub);
        out.push(pyJson({ case: index, step: i, hub: true }));
        continue;
      }
      const response = await apps[step.app ?? "public"](request(step));
      const headers: [string, string][] = [];
      response.headers.forEach((value, name) => {
        if (!SKIPPED.has(name)) headers.push([name, value]);
      });
      headers.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      const body = new TextDecoder().decode(await response.arrayBuffer());
      out.push(pyJson({ case: index, step: i, status: response.status, headers, body, calls: hub.log }));
      hub.log = [];
    }
  } finally {
    store.close();
  }
  return out;
}
