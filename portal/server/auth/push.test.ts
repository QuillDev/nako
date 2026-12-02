// Parity with the Python push.py: the same cases (push_cases.ts) run through push.py (push_driver.py)
// and push.ts, in the same folder one after the other, with the same keys, salts and clock. The key
// file, every token, every encrypted body, every request the push service gets, the subscriptions kept
// and the log lines must be the same text. The one thing neither side lets a caller fix is ECDSA's
// nonce: each token's 64-byte signature is checked against the key here instead, on both sides.
// With push.py present, uses portal/.venv or NAKO_PARITY_PYTHON.
// From portal/server: PARITY_RECORD=1 bun test auth/push.test.ts
// PARITY_NO_PYTHON=1 uses the recorded answers and verifies each fresh Bun signature.
import { expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pyJson, pyParse } from "../store/python.ts";
import { Store } from "../store/store.ts";
import { cases, keyFileCases, keyFromScalar, type PushCase } from "./push_cases.ts";
import { encrypt, Pusher, Vapid, type PushHttp } from "./push.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../.venv/bin/python");
const live = process.env.PARITY_NO_PYTHON !== "1" && ["push", "store"].every(name =>
  existsSync(resolve(here, `../../dashboard/portal/${name}.py`)));
const record = process.env.PARITY_RECORD === "1";
const parse = (value: unknown) => pyParse(JSON.stringify(value));

function py(...args: string[]) {
  const out = Bun.spawnSync([python, "-I", join(here, "push_driver.py"), ...args], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`push_driver ${args[0]} failed:\n${out.stderr.toString()}`);
  return out.stdout.toString();
}

function answers<T>(file: string, fromPython: () => T, render: (value: T) => string): T {
  const fixture = join(here, file);
  if (!live) {
    if (record) throw new Error("Cannot re-record without the Python push module");
    return JSON.parse(readFileSync(fixture, "utf8")) as T;
  }
  const value = fromPython();
  const rendered = render(value);
  if (record) writeFileSync(fixture, rendered);
  else if (!existsSync(fixture) || readFileSync(fixture, "utf8") !== rendered) {
    throw new Error(`${file} changed; re-record with PARITY_RECORD=1 bun test auth/push.test.ts`);
  }
  return value;
}

const errorOf = (error: unknown) => [(error as Error).name, (error as Error).message];

async function runCase(case_: PushCase, root: string) {
  mkdirSync(root, { recursive: true });
  const scalars = [...(case_.scalars ?? [])];
  let salts = 0;
  const generate = () => keyFromScalar(scalars.shift()!);
  const keyPath = join(root, case_.path ?? "vapid.pem");
  if (case_.mkdir) mkdirSync(keyPath, { recursive: true });
  if (case_.pem !== undefined) writeFileSync(keyPath, case_.pem);
  let vapid: Vapid;
  try {
    vapid = new Vapid(keyPath, case_.subject ?? "mailto:owner@example.test", { clock: () => case_.clock ?? 1764633600.75, generate });
  } catch (error) {
    return pyJson(new Map([["vapid", errorOf(error)]]));
  }
  const options = { sender: generate, salt: () => new Uint8Array(16).fill(++salts) };
  const out = new Map<string, unknown>([
    ["public_key", vapid.publicKey],
    ["pem", readFileSync(keyPath, "utf8")],
    ["mode", `0o${(statSync(keyPath).mode & 0o777).toString(8)}`],
  ]);
  const result = (run: () => string) => {
    try {
      return new Map([["ok", run()]]);
    } catch (error) {
      return new Map([["error", errorOf(error)]]);
    }
  };
  out.set("headers", (case_.headers ?? []).map((endpoint) => result(() => vapid.header(endpoint))));
  out.set("encrypt", (case_.encrypt ?? []).map(([payload, p256dh, auth]) =>
    result(() => encrypt(Buffer.from(payload), p256dh, auth, options).toString("hex"))));
  const logs: string[] = [];
  if (case_.notify) {
    const store = new Store(join(root, "portal.db"));
    for (const [endpoint, keys] of case_.subscriptions ?? []) store.addPush(endpoint, parse(keys));
    const sent: unknown[] = [];
    const http: PushHttp = async (url, request) => {
      sent.push(new Map<string, unknown>([["endpoint", url], ["headers", request.headers], ["body", Buffer.from(request.body).toString("hex")], ["timeout", request.timeout]]));
      // The push service answers on a later turn, as a real request does.
      await new Promise((done) => setTimeout(done, 0));
      const reply = case_.replies?.[url] ?? 201;
      if (typeof reply === "string") throw Object.assign(new Error(), { name: reply });
      return { status: reply };
    };
    const delivered = await new Pusher(http, store, vapid, { ...options, log: (line) => logs.push(line) }).notify(...case_.notify);
    out.set("notify", new Map<string, unknown>([["delivered", delivered], ["requests", sent], ["kept", store.pushes().map((p) => new Map<string, unknown>([["endpoint", p.endpoint], ["keys", p.keys]]))]]));
    store.close();
  }
  out.set("logs", logs);
  return pyJson(out);
}

const TOKEN = /vapid t=([^.,]+)\.([^.,]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)/gu;

/** Each token's signature, checked against its own public key and then blanked: the rest must be equal. */
function checkSignatures(line: string, side: string) {
  let count = 0;
  const blanked = line.replace(TOKEN, (_, head: string, claims: string, signature: string, key: string) => {
    const point = Buffer.from(key, "base64url");
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    const ok = verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
    expect({ side, signature, valid: ok }).toEqual({ side, signature, valid: true });
    expect(Buffer.from(signature, "base64url").length).toBe(64);
    count++;
    return `vapid t=${head}.${claims}.<signature>, k=${key}`;
  });
  return { blanked, count };
}

test("push.ts writes the same key file, tokens, bodies and requests as push.py, and drops the same subscriptions", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-push-parity-"));
  try {
    const all = [...cases(), ...keyFileCases()];
    const work = join(root, "work");
    const relative = (line: string, i: number) => line.replaceAll(join(work, String(i)), ".");
    const expected = answers("push-expected.json", () => {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(all));
      const lines = py("run", file, work).split("\n").slice(0, -1);
      rmSync(work, { recursive: true, force: true });
      return lines.map((line, i) => checkSignatures(relative(line, i), "python"));
    }, rows => `[\n${rows.map(row => JSON.stringify(row)).join(",\n")}\n]\n`);
    expect(expected.length).toBe(all.length);
    let signatures = 0;
    for (const [i, case_] of all.entries()) {
      const actual = checkSignatures(relative(await runCase(case_, join(work, String(i))), i), "bun");
      const wanted = expected[i]!;
      expect(actual.count).toBe(wanted.count);
      signatures += actual.count + (live ? wanted.count : 0);
      expect({ case: case_.name, line: actual.blanked }).toEqual({ case: case_.name, line: wanted.blanked });
    }
    console.log(`push parity: ${all.length} cases equal; ${signatures} token signatures verified (${live ? "python and bun" : "bun"})`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("a key file Python wrote loads in Bun as the same key, and one Bun wrote loads in Python", () => {
  const root = mkdtempSync(join(tmpdir(), "nako-push-keys-"));
  try {
    const fromPython = join(root, "python.pem");
    const fromBun = join(root, "bun.pem");
    // Replay Python's key file with Bun; pin the key Python reads from Bun's separately written file.
    const bun = new Vapid(fromBun, "mailto:owner@example.test", { generate: () => keyFromScalar("15") });
    const expected = answers("push-key-expected.json", () => {
      const made = JSON.parse(py("load", fromPython, "mailto:owner@example.test", "14")) as { public_key: string };
      const loaded = JSON.parse(py("load", fromBun, "mailto:x@example.test", "14")) as { public_key: string };
      return { made, pem: readFileSync(fromPython, "utf8"), loaded };
    }, value => JSON.stringify(value) + "\n");
    if (!live) writeFileSync(fromPython, expected.pem);
    expect(new Vapid(fromPython, "mailto:x@example.test").publicKey).toBe(expected.made.public_key);
    expect(expected.loaded).toEqual({ public_key: bun.publicKey });
    expect(statSync(fromBun).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
