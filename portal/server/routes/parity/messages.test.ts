/** Exact parity with server.py's message routes and aiohttp's form reading: every case in
 * messages_cases.ts runs through the real handlers (messages_driver.py) and through routes/messages.ts,
 * each over the same scripted hub; every answer and what the hub was handed must be the same text.
 * Needs the portal's Python (`bash scripts/setup.sh`); NAKO_PARITY_PYTHON picks another one.
 * From portal/server: PARITY_RECORD=1 bun test routes/parity/messages.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkConnectionError } from "../../../../agent/src/transports/portal-peer.ts";
import type { Upload } from "../../hub/api.ts";
import { PyValueError } from "../../pyjson.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { pyJson } from "../../store/python.ts";
import { Store } from "../../store/store.ts";
import { messageRoutes, type MessagesHub } from "../messages.ts";
import { messagesCases, type MessagesCase } from "./messages_cases.ts";
import { routeParity } from "./recorded.ts";

const here = import.meta.dir;
const parity = routeParity("messages");
const ORIGIN = "https://portal.example.test";

const shown = (files: Upload[] = []) => files.map((f) => ({ filename: f.filename, content_type: f.content_type ?? null, size: f.data.length, sha256: createHash("sha256").update(f.data).digest("hex").slice(0, 16) }));

function fakeHub(c: MessagesCase, log: unknown[][]): MessagesHub {
  const answer = (name: string) => {
    const given = c.answers?.[name] ?? { status: "sent" };
    if (given !== null && typeof given === "object" && "raise" in given) {
      const { raise, message } = given as { raise: string; message?: string };
      if (raise === "value") throw new PyValueError(message ?? "nope");
      throw new LinkConnectionError("Nako is offline");
    }
    return given as Record<string, unknown>;
  };
  return {
    connected: c.connected ?? true,
    create: async (text, files, title = null, cwd = null, yolo = false, archived = false, sender = null, model = null) => {
      log.push(["create", text, shown(files), title, cwd, yolo, archived, sender, model]);
      return { session: "20261202_000000_000001", ...answer("create") };
    },
    send: async (session, text, files, sender = null, clientId = null) => {
      log.push(["send", session, text, shown(files), sender, clientId]);
      return answer("send");
    },
  };
}

async function runCase(c: MessagesCase, root: string, index: number) {
  const store = new Store(join(root, `${index}.db`));
  const key = new TextEncoder().encode("passkey");
  store.addCredential(key, new TextEncoder().encode("key"), 0, "phone");
  const token = store.startLogin(key);
  const log: unknown[][] = [];
  const origin = portalOrigin(ORIGIN);
  const app = portal(origin, messageRoutes(store, origin, fakeHub(c, log)));
  const out: unknown[] = [];
  for (const step of c.requests) {
    const headers: Record<string, string> = { Host: "portal.example.test", Origin: ORIGIN };
    if (step.signed_in ?? true) headers.Cookie = `__Host-portal=${token}`;
    if (step.type !== undefined && step.type !== null) headers["Content-Type"] = step.type;
    const response = await app(new Request(`http://127.0.0.1${step.path}`, { method: "POST", headers, body: Buffer.from(step.body ?? "", "base64") }));
    out.push([response.status, response.headers.get("Content-Type"), await response.text(), log.splice(0)]);
  }
  store.close();
  return pyJson(out);
}

test("sending a message answers as server.py does in every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-messages-parity-"));
  try {
    const expected = await parity.answers(() => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(messagesCases));
      const run = Bun.spawnSync([parity.python, "-I", join(here, "messages_driver.py"), file], { stdout: "pipe", stderr: "pipe" });
      if (run.exitCode !== 0) throw new Error(`messages_driver.py failed:\n${run.stderr.toString()}`);
      return run.stdout.toString().split("\n").slice(0, -1);
    });
    expect(expected.length).toBe(messagesCases.length);
    const differ = [];
    for (const [i, c] of messagesCases.entries()) {
      const actual = await runCase(c, root, i);
      if (actual !== expected[i]) {
        if (process.env.PARITY_DIFF) writeFileSync(`${process.env.PARITY_DIFF}-${i}.json`, JSON.stringify({ python: JSON.parse(expected[i]!), bun: JSON.parse(actual) }));
        differ.push({ case: c.name, python: expected[i]!.slice(0, 3000), bun: actual.slice(0, 3000) });
      }
    }
    console.log(`message parity: ${messagesCases.length} cases, ${messagesCases.reduce((n, c) => n + c.requests.length, 0)} requests, ${messagesCases.length - differ.length} equal`);
    expect(differ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 300_000);
