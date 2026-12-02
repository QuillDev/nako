/** Exact parity with server.py's /api/file, sign-out and passkey removal: every case in files_cases.ts
 * runs through the real handlers (files_driver.py) and through routes/sessions.ts and routes/ws.ts
 * over the same fixture files, scripted hub and fake sockets; answers (headers, body hash), hub and
 * socket calls, and the logins left must be the same text. Needs the portal's Python (`bash scripts/setup.sh`).
 * From portal/server: PARITY_RECORD=1 bun test routes/parity/files.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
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
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("files");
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
    open: async (session: string) => {
      log.push(["open", session]);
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
    const expected = await parity.answers(() => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(cases));
      const run = Bun.spawnSync([parity.python, "-I", join(here, "files_driver.py"), file], { stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: fixtureHome } });
      if (run.exitCode !== 0) throw new Error(`files_driver.py failed:\n${run.stderr.toString()}`);
      return run.stdout.toString().split("\n").slice(0, -1).map((line) => line.replaceAll(root, "."));
    });
    expect(expected.length).toBe(cases.length);
    process.env.HOME = fixtureHome;
    const differ = [];
    for (const [i, c] of cases.entries()) {
      const actual = (await runCase(c, root, i)).replaceAll(root, ".");
      if (actual !== expected[i]) {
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
