/** Exact parity with server.py's owner routes: every case in owner_cases.ts runs through the real
 * handlers (owner_driver.py) and through routes/owner.ts, each over the same scripted hub, link
 * picker and machine panel; every answer, every call and the saved profile and restart plan must be
 * the same text. Needs the portal's Python (`bash scripts/setup.sh`).
 * From portal/server: PARITY_RECORD=1 bun test routes/parity/owner.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkConnectionError, ValueError } from "../../../../agent/src/transports/portal-peer.ts";
import type { AgentCall, Frame } from "../../hub/api.ts";
import { PyValueError } from "../../pyjson.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson, pyParse } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { ownerRoutes, restartPanel, type OwnerHub } from "../owner.ts";
import { ownerCases, type OwnerCase } from "./owner_cases.ts";
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("owner");
const ORIGIN = "https://portal.example.test";

/** owner_driver.py's scripted hub, link and readers: each call logged, answered from the case. */
function scripted(c: OwnerCase, log: unknown[][]) {
  const answer = (name: string, args: unknown[], refusal: (m: string) => Error = (m) => new PyValueError(m)) => {
    log.push([name, ...args]);
    const given = c.answers?.[name];
    if (given !== null && typeof given === "object" && "raise" in given) {
      const { raise, message } = given as { raise: string; message?: string };
      if (raise === "value") throw refusal(message ?? "nope");
      if (raise === "offline") throw new LinkConnectionError("Nako is offline");
      throw new Error("broken");
    }
    return given === undefined ? null : pyParse(JSON.stringify(given));
  };
  const hub: OwnerHub = {
    connected: c.connected ?? true,
    inboxes: new Set(["left over"]),
    backend: (async (method: string, ...args: unknown[]) => answer(method, args)) as AgentCall,
    invalidateModels: () => void log.push(["invalidateModels", hub.inboxes === null]),
    broadcast: async (frame: Frame) => void log.push(["broadcast", frame]),
  };
  // The link refuses with the peer's ValueError, as hub/link.ts does.
  const backends = c.backends ? { backendState: () => answer("backend_state", []), setActiveBackend: async (name: unknown) => answer("set_active_backend", [name], (m) => new ValueError(m)) } : null;
  const reader = (name: string) => ({ reset: () => void log.push([`${name}.reset`]), invalidateHome: () => void log.push([`${name}.invalidateHome`]) });
  const ops = c.ops === null ? null : { running: () => (log.push(["ops.running"]), c.ops?.running ?? false), start: async (kind: string) => void log.push(["ops.start", kind]) };
  return { hub, backends, ops, prs: c.prs ? reader("prs") : null, inspector: c.inspector ? reader("inspector") : null };
}

async function runCase(c: OwnerCase, root: string, index: number) {
  const store = new Store(join(root, `${index}.db`));
  const key = new TextEncoder().encode("passkey");
  store.addCredential(key, new TextEncoder().encode("key"), 0, "phone");
  const token = store.startLogin(key);
  for (const [name, value] of Object.entries(c.meta ?? {})) store.setMeta(name, pyParse(JSON.stringify(value)));
  const log: unknown[][] = [];
  const { hub, backends, ops, prs, inspector } = scripted(c, log);
  const origin = portalOrigin(ORIGIN);
  const panel = restartPanel(store, hub, ops, { sleep: async () => {}, monotonic: (() => { let t = 0; return () => (t += 1); })() });
  const shown = { clear: () => void log.push(["shown.clear"]) };
  const app = portal(origin, ownerRoutes(store, origin, { hub, backends, panel, shown, prs, inspector, environments: c.environments ? {} : null, machineLoad: c.machineLoad ? {} : null }));
  const out: unknown[] = [];
  for (const step of c.requests) {
    const headers: Record<string, string> = { Host: "portal.example.test" };
    const from = step.origin === undefined ? ORIGIN : step.origin;
    if (from) headers.Origin = from;
    if (step.signed_in ?? true) headers.Cookie = `__Host-portal=${token}`;
    if (step.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await app(new Request(`http://127.0.0.1${step.path}`, { method: step.method, headers, body: step.body }));
    out.push([response.status, response.headers.get("Content-Type"), await response.text(), log.splice(0), store.meta("profile", null), store.meta("gateway_restart_plan", null)]);
  }
  store.close();
  return pyJson(out);
}

test("the owner routes answer as server.py's do in every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-owner-parity-"));
  try {
    const expected = await parity.answers(() => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(ownerCases));
      const run = Bun.spawnSync([parity.python, "-I", join(here, "owner_driver.py"), file], { stdout: "pipe", stderr: "pipe" });
      if (run.exitCode !== 0) throw new Error(`owner_driver.py failed:\n${run.stderr.toString()}`);
      return run.stdout.toString().split("\n").slice(0, -1);
    });
    expect(expected.length).toBe(ownerCases.length);
    const differ = [];
    for (const [i, c] of ownerCases.entries()) {
      const actual = await runCase(c, root, i);
      if (actual !== expected[i]) differ.push({ case: c.name, python: expected[i], bun: actual });
    }
    console.log(`owner parity: ${ownerCases.length} cases, ${ownerCases.reduce((n, c) => n + c.requests.length, 0)} requests, ${ownerCases.length - differ.length} equal`);
    expect(differ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
