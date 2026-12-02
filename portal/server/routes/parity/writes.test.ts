/** Exact parity with server.py's chat edit routes: every case in writes_cases.ts runs through the real
 * handlers (writes_driver.py) and through routes/sessions.ts, each over the same scripted hub; every
 * answer and every hub call must be the same text. Needs the portal's Python (`bash scripts/setup.sh`).
 * From portal/server: PARITY_RECORD=1 bun test routes/parity/writes.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkConnectionError } from "../../../../agent/src/transports/portal-peer.ts";
import { PyValueError } from "../../pyjson.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson, pyParse } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { sessionWriteRoutes, type WritesHub } from "../sessions.ts";
import { writesCases, type WritesCase } from "./writes_cases.ts";
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("writes");
const ORIGIN = "https://portal.example.test";

/** driver.py's FakeHub: each method logs its call and answers from the case's script. */
function fakeHub(c: WritesCase, log: unknown[][]) {
  const answer = (name: string, args: unknown[]) => {
    log.push([name, ...args]);
    const given = c.answers?.[name];
    if (given !== null && typeof given === "object" && "raise" in given) {
      const { raise, message } = given as { raise: string; message?: string };
      if (raise === "value") throw new PyValueError(message ?? "nope");
      if (raise === "offline") throw new LinkConnectionError("Nako is offline");
      throw new Error("broken");
    }
    return given === undefined ? null : pyParse(JSON.stringify(given));
  };
  const hub: WritesHub = {
    connected: c.connected ?? true,
    running: new Set(c.running ?? []),
    backend: (async (method: string, ...args: unknown[]) => answer(method, args)) as WritesHub["backend"],
    sessionModel: async (s) => answer("sessionModel", [s]),
    setSessionModel: async (s, body) => answer("setSessionModel", [s, body]),
    processes: async (s) => answer("processes", [s]),
    processLog: async (s, p, lines) => answer("processLog", [s, p, lines]),
    command: async (s, text) => answer("command", [s, text]),
    interrupt: async (s) => answer("interrupt", [s]),
    archive: async (s, archived) => answer("archive", [s, archived]),
    pin: async (s, pinned) => answer("pin", [s, pinned]),
    rename: async (s, title) => answer("rename", [s, title]),
    answer: async (id, result) => answer("answer", [id, result]),
  };
  const prs = c.prs === false ? null : { forSession: async (s: string, o: { refresh: boolean; passive: boolean }) => answer("forSession", [s, o.refresh, o.passive]) };
  return { hub, prs };
}

async function runCase(c: WritesCase, root: string, index: number) {
  const store = new Store(join(root, `${index}.db`));
  const key = new TextEncoder().encode("passkey");
  store.addCredential(key, new TextEncoder().encode("key"), 0, "phone");
  const token = store.startLogin(key);
  const log: unknown[][] = [];
  const { hub, prs } = fakeHub(c, log);
  const origin = portalOrigin(ORIGIN);
  const app = portal(origin, sessionWriteRoutes(store, origin, hub, { prs }));
  const out: unknown[] = [];
  for (const step of c.requests) {
    const headers: Record<string, string> = { Host: "portal.example.test" };
    const from = step.origin === undefined ? ORIGIN : step.origin;
    if (from) headers.Origin = from;
    if (step.signed_in ?? true) headers.Cookie = `__Host-portal=${token}`;
    if (step.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await app(new Request(`http://127.0.0.1${step.path}`, { method: step.method, headers, body: step.body }));
    out.push([response.status, response.headers.get("Content-Type"), await response.text(), log.splice(0)]);
  }
  store.close();
  return pyJson(out);
}

test("the chat edit routes answer as server.py's do in every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-writes-parity-"));
  try {
    const expected = await parity.answers(() => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(writesCases));
      const run = Bun.spawnSync([parity.python, "-I", join(here, "writes_driver.py"), file], { stdout: "pipe", stderr: "pipe" });
      if (run.exitCode !== 0) throw new Error(`writes_driver.py failed:\n${run.stderr.toString()}`);
      return run.stdout.toString().split("\n").slice(0, -1);
    });
    expect(expected.length).toBe(writesCases.length);
    const differ = [];
    for (const [i, c] of writesCases.entries()) {
      const actual = await runCase(c, root, i);
      if (actual !== expected[i]) differ.push({ case: c.name, python: expected[i], bun: actual });
    }
    console.log(`chat edit parity: ${writesCases.length} cases, ${writesCases.reduce((n, c) => n + c.requests.length, 0)} requests, ${writesCases.length - differ.length} equal`);
    expect(differ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
