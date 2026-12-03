/** The original list, read marks, errors and chat state, with row-id windows in place of Python offsets. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../../hub/hub.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson, pyParse } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { ShownFiles, sessionsRoutes } from "../sessions.ts";
import { scenarios, type Scenario } from "./sessions_cases.ts";
import { forApp, openedMessages, page } from "../../transcript/transcript.ts";
import { recorded } from "./recorded.ts";

const ORIGIN = "https://portal.example.test";

function backend(world: Scenario["world"], calls: unknown[]) {
  const copy = (value: unknown) => (value === undefined ? null : pyParse(JSON.stringify(value)));
  const answers: Record<string, (...args: unknown[]) => unknown> = {
    sessions: () => copy(world?.sessions ?? []) ?? [],
    archived_sessions: () => copy(world?.archived_sessions ?? []) ?? [],
    thread_page: (session, before, since) => {
      const thread = world?.threads?.[String(session)];
      if (!thread) return null;
      const raw = thread.messages as Record<string, unknown>[];
      const shown = openedMessages(raw, { posts: world?.chats?.[String(session)] === "inbox" }) as Record<string, unknown>[];
      const eligible = shown.filter((m, i) => since ? Number(m.row_id ?? i + 1) >= Number(since) : before === null || Number(m.row_id ?? i + 1) < Number(before));
      const [start, rows] = since ? [0, eligible] : page(eligible);
      return copy({ title: thread.title, source: thread.source, cursor: start ? Number(eligible[start]!.row_id) : since && shown.some(m => Number(m.row_id) < Number(since)) ? Number(eligible[0]?.row_id ?? since) : 0,
        messages: rows.map(forApp), last_active: raw.length ? Math.max(...raw.flatMap(m => typeof m.timestamp === "number" ? [m.timestamp] : [])) : null });
    },
    chat_of: (session) => world?.chats?.[session as string] ?? null,
  };
  return async (method: string, ...args: unknown[]) => {
    calls.push([method, ...args]);
    return answers[method]!(...args);
  };
}

async function runScenario(scenario: Scenario, root: string) {
  const calls: unknown[] = [];
  let made = 0;
  const store = new Store(join(root, `${scenario.name.replace(/\W/g, "_")}.db`), { tokenHex: (n) => (++made).toString(16).padStart(n * 2, "0") });
  store.addCredential(new TextEncoder().encode("passkey"), new TextEncoder().encode("key"), 0, "phone");
  const token = store.startLogin(new TextEncoder().encode("passkey"));
  const hub = new Hub(backend(scenario.world, calls) as never, { warn: () => {} });
  for (const group of scenario.groups ?? []) {
    const made = store.createGroup(group.name);
    for (const chat of group.chats ?? []) store.setChatGroup(chat, made.id);
  }
  for (const [chat, meta] of Object.entries(scenario.thread_meta ?? {})) store.setThreadMeta(chat, meta);
  for (const [key, value] of Object.entries(scenario.meta ?? {})) store.setMeta(key, value);
  const given = scenario.hub ?? {};
  for (const s of given.running ?? []) hub.running.add(s);
  for (const s of given.unread ?? []) hub.unread.add(s);
  if (given.inboxes !== undefined) hub.inboxes = given.inboxes === null ? null : new Set(given.inboxes);
  if (given.connected !== undefined) hub.connected = given.connected;
  for (const [s, status] of Object.entries(given.status ?? {})) hub.status.set(s, status);
  for (const [s, title] of Object.entries(given.titles ?? {})) hub.titles.set(s, title);
  for (const [id, request] of Object.entries(given.requests ?? {})) hub.requests.set(id, request);
  const origin = portalOrigin(ORIGIN);
  const app = portal(origin, sessionsRoutes(store, origin, hub, new ShownFiles(() => Date.now() / 1000)));
  const answers: unknown[] = [];
  for (const step of scenario.requests) {
    const headers: Record<string, string> = { Host: "portal.example.test" };
    if (step.signed_in ?? true) headers.Cookie = `__Host-portal=${token}`;
    const response = await app(new Request(`http://127.0.0.1${step.path}`, { method: step.method ?? "GET", headers }));
    answers.push([response.status, response.headers.get("Content-Type"), await response.text()]);
  }
  const seen = Object.fromEntries((store as unknown as { run(sql: string): unknown[][] }).run("SELECT key, value FROM meta").filter((r) => String(r[0]).startsWith("seen:")));
  store.close();
  return pyJson({ answers, calls, seen });
}

test("chat list parity and row-paged opens against the recorded projected rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-sessions-parity-"));
  try {
    const expected = recorded<string>("sessions");
    expect(expected.length).toBe(scenarios.length);
    // Python's since=0 fixture contains the entire projected long chat. Use its
    // recorded rows as an independent oracle for row-id windows.
    const referenceAnswers = expected.map(line => JSON.parse(line));
    const transcriptCase = scenarios.findIndex(s => s.requests.some(r => r.path.includes("since=0")));
    const fullRead = scenarios[transcriptCase]!.requests.findIndex(r => r.path.includes("since=0"));
    const full = JSON.parse(referenceAnswers[transcriptCase].answers[fullRead][2]).messages as Record<string, unknown>[];
    for (const [i, scenario] of scenarios.entries()) {
      const actual = JSON.parse(await runScenario(scenario, root));
      const reference = referenceAnswers[i];
      expect(actual.seen).toEqual(reference.seen);
      let inboxes = scenario.hub?.inboxes ?? null;
      const calls: unknown[][] = [];
      for (const [j, step] of scenario.requests.entries()) {
        const url = new URL(step.path, ORIGIN);
        const [status, type, body] = actual.answers[j];
        const [oldStatus, oldType, oldBody] = reference.answers[j];
        expect([status, type]).toEqual([oldStatus, oldType]);
        if (url.pathname === "/api/sessions") {
          if (status === 200) {
            calls.push([url.searchParams.has("archived") && url.searchParams.get("archived") === "only" ? "archived_sessions" : "sessions"]);
            if (calls.at(-1)![0] === "sessions") inboxes = (scenario.world?.sessions ?? []).filter(s => s.chat_id === "inbox").map(s => String(s.id));
          }
          expect(body).toBe(oldBody);
          continue;
        }
        const id = url.pathname.split("/").at(-1)!;
        if (status !== 200) {
          if (JSON.parse(body).error === "No such chat") calls.push(["thread_page", id, null, null]);
          expect(body).toBe(oldBody);
          continue;
        }
        const position = (key: string) => {
          const value = url.searchParams.get(key);
          return value === null ? null : Math.min(Number.MAX_SAFE_INTEGER, Number(value.replace("٣", "3")));
        };
        const before = url.searchParams.has("since") ? null : position("before"), since = position("since") || null;
        calls.push(["thread_page", id, before, since]);
        if (scenario.hub?.connected !== false && (!inboxes || inboxes.includes(id))) {
          calls.push(["sessions"]);
          inboxes = (scenario.world?.sessions ?? []).filter(s => s.chat_id === "inbox").map(s => String(s.id));
        }
        const old = JSON.parse(oldBody), fresh = JSON.parse(body);
        const rows = id.endsWith("_aaaaaa") ? full : old.messages;
        const eligible = rows.filter((r: Record<string, unknown>, k: number) => since ? Number(r.row_id ?? k+1) >= since : before === null || Number(r.row_id ?? k+1) < before);
        const [start, messages] = since ? [0, eligible] : page(eligible);
        expect(fresh).toEqual({ ...old, start: 0, cursor: start ? eligible[start].row_id : since && rows.some((m: Record<string, unknown>) => Number(m.row_id) < since) ? (eligible[0]?.row_id ?? since) : 0, messages });
      }
      expect(actual.calls).toEqual(calls);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
