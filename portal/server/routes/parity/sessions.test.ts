/** Exact parity with server.py's chat routes: every scenario in sessions_cases.ts runs through the real
 * Python portal (sessions_driver.py) and through routes/sessions.ts over hub/hub.ts, with the same
 * scripted backend; answers, backend calls and stored read marks must be the same text.
 * Needs the portal's Python (`bash scripts/setup.sh`); NAKO_PARITY_PYTHON picks another one.
 * From portal/server: PARITY_RECORD=1 bun test routes/parity/sessions.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../../hub/hub.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson, pyParse } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { ShownFiles, sessionsRoutes } from "../sessions.ts";
import { scenarios, type Scenario } from "./sessions_cases.ts";
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("sessions", "hub");
const ORIGIN = "https://portal.example.test";

function backend(world: Scenario["world"], calls: unknown[]) {
  const copy = (value: unknown) => (value === undefined ? null : pyParse(JSON.stringify(value)));
  const answers: Record<string, (...args: unknown[]) => unknown> = {
    sessions: () => copy(world?.sessions ?? []) ?? [],
    archived_sessions: () => copy(world?.archived_sessions ?? []) ?? [],
    thread: (session) => copy(world?.threads?.[session as string]),
    chat_of: (session) => world?.chats?.[session as string] ?? null,
  };
  return async (method: string, ...args: unknown[]) => {
    calls.push(method === "thread" ? [method, args[0]] : [method, ...args]);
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

test("the chat routes answer as server.py's do in every scenario", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-sessions-parity-"));
  try {
    const expected = await parity.answers(() => {
      const file = join(root, "scenarios.json");
      writeFileSync(file, JSON.stringify(scenarios));
      const out = Bun.spawnSync([parity.python, "-I", join(here, "sessions_driver.py"), file], { stdout: "pipe", stderr: "pipe" });
      if (out.exitCode !== 0) throw new Error(`sessions_driver.py failed:\n${out.stderr.toString()}`);
      return out.stdout.toString().split("\n").slice(0, -1);
    });
    expect(expected.length).toBe(scenarios.length);
    const differ = [];
    for (const [i, scenario] of scenarios.entries()) {
      const actual = await runScenario(scenario, root);
      if (actual !== expected[i]) differ.push({ scenario: scenario.name, python: expected[i], bun: actual });
    }
    console.log(`sessions parity: ${scenarios.length} scenarios, ${scenarios.reduce((n, s) => n + s.requests.length, 0)} requests, ${scenarios.length - differ.length} equal`);
    expect(differ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
