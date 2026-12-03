/** Compare HTTP answers, login state and socket calls with the Python fixtures.
 * A miss now reads a page, as asserted below. */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { ShownFiles, fileRoutes } from "../sessions.ts";
import { Sockets, loginRoutes, type SocketClient } from "../ws.ts";
import { filesCases, fixtures, type FilesCase } from "./files_cases.ts";
import { recorded } from "./recorded.ts";

const ORIGIN = "https://portal.example.test";
const NOW = 1764633600.25;
const SKIPPED = new Set(["date", "server", "content-length", "transfer-encoding", "connection", "keep-alive"]);
const LOGINS = { current: "passkey", second: "passkey", other: "other-passkey" } as const;
const text = (value: string) => new TextEncoder().encode(value);
const byText = (a: unknown, b: unknown) => (pyJson(a) < pyJson(b) ? -1 : pyJson(a) > pyJson(b) ? 1 : 0);

async function runCase(c: FilesCase, root: string, index: number) {
  let made = 0;
  const store = new Store(join(root, `${index}.db`), { clock: () => NOW, tokenUrlsafe: () => `login-${++made}` });
  store.addCredential(text("passkey"), text("key"), 0, "phone");
  store.addCredential(text("other-passkey"), text("key"), 0, "laptop");
  const tokens = Object.fromEntries(Object.entries(LOGINS).map(([name, credential]) => [name, store.startLogin(text(credential))]));
  const log: unknown[][] = [];
  let transcripts = c.transcripts ?? {};
  const hub = {
    connected: c.connected ?? true,
    openPage: async (session: string, before: number | null, since: number | null) => {
      log.push(["openPage", session, before, since]);
      const thread = transcripts[session];
      if (thread === undefined) throw new (await import("../../pyjson.ts")).PyValueError("No such chat");
      return { messages: structuredClone(thread) };
    },
  };
  const names = new Map<SocketClient, string>();
  const sockets = new Sockets({ leave: (client) => log.push(["leave", names.get(client as SocketClient)]) });
  for (const [name, credential] of Object.entries(LOGINS)) {
    const client: SocketClient = { token: tokens[name]!, credential: text(credential), revoked: false, sendText: async () => {}, close: (code, reason) => void log.push(["close", name, code, reason]) };
    names.set(client, name);
    sockets.all.add(client);
  }
  const origin = portalOrigin(ORIGIN);
  const app = portal(origin, { ...fileRoutes(store, origin, hub, new ShownFiles(() => NOW)), ...loginRoutes(store, origin, sockets) });
  const out: unknown[] = [];
  for (const step of c.requests) {
    if ("hub" in step) {
      if (step.hub.connected !== undefined) hub.connected = step.hub.connected;
      if (step.hub.transcripts) transcripts = { ...transcripts, ...step.hub.transcripts };
      out.push("hub");
      continue;
    }
    const method = step.method ?? "GET";
    const headers: Record<string, string> = { Host: "portal.example.test", ...step.headers };
    const from = step.origin === undefined ? (method === "POST" ? ORIGIN : null) : step.origin;
    if (from) headers.Origin = from;
    const login = step.login === undefined ? "current" : step.login;
    if (login) headers.Cookie = `__Host-portal=${tokens[login]}`;
    const response = await app(new Request(`http://127.0.0.1${step.path}`, { method, headers }));
    const body = new Uint8Array(await response.arrayBuffer());
    const shown: [string, string][] = [];
    response.headers.forEach((value, name) => {
      if (!SKIPPED.has(name.toLowerCase())) shown.push([name.toLowerCase(), value]);
    });
    out.push([response.status, shown.sort(byText), body.length, createHash("sha256").update(body).digest("hex").slice(0, 16), log.splice(0).sort(byText)]);
  }
  const run = (store as unknown as { run(sql: string): unknown[][] }).run.bind(store);
  const logins = Object.fromEntries(run("SELECT credential_id, count(*) FROM logins GROUP BY credential_id ORDER BY credential_id").map(([id, n]) => [Buffer.from(id as Uint8Array).toString(), n]));
  const credentials = run("SELECT id FROM credentials ORDER BY id").map(([id]) => Buffer.from(id as Uint8Array).toString());
  store.close();
  return pyJson({ answers: out, logins, credentials });
}

test("/api/file, signing out and removing a passkey answer as server.py's do in every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-files-parity-"));
  const home = process.env.HOME;
  try {
    const { home: fixtureHome } = fixtures(root);
    const cases = filesCases(root);
    const expected = recorded<string>("files");
    expect(expected.length).toBe(cases.length);
    process.env.HOME = fixtureHome;
    const differ = [];
    for (const [i, c] of cases.entries()) {
      const actual = (await runCase(c, root, i)).replaceAll(root, ".");
      // The fixture fits one page. HTTP answers are unchanged, authorization now reads that page.
      const reference = JSON.parse(expected[i]!);
      for (const answer of reference.answers) if (Array.isArray(answer)) {
        answer[4] = answer[4].map((call: string[]) => call[0] === "open" ? ["openPage", call[1], null, null] : call);
      }
      if (actual !== pyJson(reference)) {
        if (process.env.PARITY_DIFF) writeFileSync(`${process.env.PARITY_DIFF}-${i}.json`, JSON.stringify({ python: JSON.parse(expected[i]!), bun: JSON.parse(actual) }));
        differ.push({ case: c.name, python: expected[i]!.slice(0, 3000), bun: actual.slice(0, 3000) });
      }
    }
    console.log(`file/logout parity: ${cases.length} cases, ${cases.reduce((n, c) => n + c.requests.length, 0)} requests, ${cases.length - differ.length} equal`);
    expect(differ).toEqual([]);
  } finally {
    process.env.HOME = home;
    Bun.spawnSync(["chmod", "-R", "u+rwX", root]);
    rmSync(root, { recursive: true, force: true });
  }
}, 300_000);

test("file grants follow the returned rows, their original expiry and the active source", async () => {
  let now = 0;
  const shown = new ShownFiles(() => now);
  const read = (before: number | null, since: number | null, row: number, text: string, cursor = 0) =>
    shown.page({ connected: true, openPage: async () => ({ cursor, messages: [{ role: "assistant", row_id: row, text }] }) }, "chat", before, since);
  await read(null, null, 10, "MEDIA:/latest.png", 10);
  await read(10, null, 2, "MEDIA:/old.png");
  now = 25;
  await read(null, 10, 10, "MEDIA:/edited.png");
  expect(shown.has("chat", "/latest.png")).toBe(false);
  expect(shown.has("chat", "/old.png")).toBe(true);
  now = 31;
  expect(shown.has("chat", "/old.png")).toBe(false);
  expect(shown.has("chat", "/edited.png")).toBe(true);
  const pending = Promise.withResolvers<Record<string, unknown>>();
  const late = shown.page({ connected: true, openPage: () => pending.promise }, "chat", null, null);
  shown.clear();
  pending.resolve({ messages: [{ role: "assistant", row_id: 30, text: "MEDIA:/other-profile.png" }] });
  await expect(late).rejects.toThrow("Chat source changed");
  expect(shown.has("chat", "/other-profile.png")).toBe(false);
});
