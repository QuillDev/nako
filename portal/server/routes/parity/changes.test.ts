// From portal/server: PARITY_RECORD=1 bun test routes/parity/changes.test.ts
// PARITY_NO_PYTHON=1 uses the recorded answers without starting Python.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkConnectionError } from "../../../../agent/src/transports/portal-peer.ts";
import type { Hub as HubApi } from "../../hub/api.ts";
import { Hub } from "../../hub/hub.ts";
import { PyValueError } from "../../pyjson.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson, pyParse } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { changesRoutes } from "../changes.ts";
import { changesCases, post, type ChangesCase } from "./changes_cases.ts";
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("changes", "hub");
const origin = portalOrigin("https://portal.example.test");

async function runCase(c: ChangesCase, root: string, index: number) {
  const store = new Store(join(root, `${index}.db`));
  const key = new TextEncoder().encode("passkey");
  store.addCredential(key, key, 0, "phone");
  const token = store.startLogin(key);
  const calls: unknown[][] = [];
  const hub = new Hub(async (method, ...args) => {
    calls.push([method, ...args]);
    const answer = c.answers?.[method] ?? null;
    if (answer && typeof answer === "object" && "raise" in answer) {
      const { raise, message } = answer as { raise: string; message: string };
      if (raise === "value") throw new PyValueError(message);
      if (raise === "connection") throw new LinkConnectionError(message);
      throw new Error(message);
    }
    return pyParse(JSON.stringify(answer));
  });
  hub.connected = c.connected ?? true;
  const frames: string[][] = [[], []];
  for (const tab of frames) hub.join({ sendText: async (frame) => { tab.push(frame); } });
  const app = portal(origin, changesRoutes(store, origin, hub as unknown as HubApi));
  const out: [number, string | null, string, unknown[][], string[][]][] = [];
  for (const step of c.requests) {
    const headers: Record<string, string> = { Host: origin.hostname };
    const from = step.origin === undefined ? origin.origin : step.origin;
    if (from) headers.Origin = from;
    if (step.signedIn ?? true) headers.Cookie = `__Host-portal=${token}`;
    if (step.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await app(new Request(`http://127.0.0.1${step.path}`, { method: step.method, headers, body: step.body }));
    const text = await response.text();
    if (step.sensitive) expect(text.includes(step.sensitive)).toBe(false);
    out.push([response.status, response.headers.get("Content-Type"), text, calls.splice(0), frames.map((tab) => tab.splice(0))]);
  }
  store.close();
  return out;
}

test("settings changes match Python's HTTP answers, agent calls and frames on both tabs", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-changes-parity-"));
  try {
    const expected = await parity.answers(() => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(changesCases));
      const run = Bun.spawnSync([parity.python, "-I", join(here, "changes_driver.py"), file], { stdout: "pipe", stderr: "pipe" });
      if (run.exitCode !== 0) throw new Error(`changes_driver.py failed:\n${run.stderr.toString()}`);
      for (const c of changesCases) {
        for (const { sensitive } of c.requests) if (sensitive) expect(run.stderr.toString().includes(sensitive)).toBe(false);
      }
      return run.stdout.toString().trimEnd().split("\n");
    });
    expect(expected.length).toBe(changesCases.length);
    for (const [i, c] of changesCases.entries()) {
      const actual = await runCase(c, root, i);
      expect(pyJson(actual), c.name).toBe(expected[i]!);
    }
    console.log(`settings changes parity: ${changesCases.length} scenarios, ${changesCases.reduce((n, c) => n + c.requests.length, 0)} requests`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("rejected credentials don't reach the response or portal log even if the agent echoes them", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-changes-redaction-"));
  const warn = console.warn;
  const logs: unknown[][] = [];
  console.warn = (...args) => { logs.push(args); };
  try {
    const marker = "fixture-do-not-echo-885";
    const requests = [
      post("/api/mcp/servers", { name: "sample", token: marker }),
      post("/api/providers/sample/key", { value: marker }),
      post("/api/providers/sample/accounts/signin/attempt/code", { code: marker }),
      post("/api/secrets/SAMPLE", { value: marker }),
    ];
    const refusal = { raise: "value", message: `Rejected ${marker}` };
    const result = await runCase({ name: "echoed errors", requests: requests.map((step) => ({ ...step, sensitive: marker })), answers: {
      mcp_add: refusal, set_provider_key: refusal, finish_account_signin: { ...refusal, raise: "other" }, secrets: [], set_secret: refusal,
    } }, root, 0);
    expect(result.map(([status, , body]) => [status, JSON.parse(body)])).toEqual([
      [400, { error: "Rejected [redacted]" }], [400, { error: "Rejected [redacted]" }],
      [502, { error: "Rejected [redacted]" }], [400, { error: "Rejected [redacted]" }],
    ]);
    expect(logs.flat().join(" ").includes(marker)).toBe(false);
  } finally {
    console.warn = warn;
    rmSync(root, { recursive: true, force: true });
  }
});
