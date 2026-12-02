// Parity with Python's webauthn.verify_registration: register_driver.py builds every ceremony once
// (with the tests' own CBOR encoder), runs it through webauthn.py, and register.ts must say the same
// thing for the same bytes: the stored id, key bytes and counter, or the same refusal message.
// With webauthn.py present, uses portal/.venv or NAKO_PARITY_PYTHON.
// From portal/server: PARITY_RECORD=1 bun test auth/register.test.ts
// PARITY_NO_PYTHON=1 uses the recorded ceremony inputs and answers.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PyValueError } from "../pyjson.ts";
import { pyJson } from "../store/python.ts";
import { verifyRegistration } from "./register.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../.venv/bin/python");

const live = process.env.PARITY_NO_PYTHON !== "1" && existsSync(resolve(here, "../../dashboard/portal/webauthn.py"));
const record = process.env.PARITY_RECORD === "1";
const fixture = join(here, "register-expected.json");

type Item = { name: string; client: string; att: string; challenge: string; origins: string[]; rp_id: string };

type Ceremony = { item: Item; expected: string };

function py(...args: string[]) {
  const out = Bun.spawnSync([python, "-I", join(here, "register_driver.py"), ...args], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`register_driver ${args[0]} failed:\n${out.stderr.toString()}`);
  return out.stdout.toString();
}

const hex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));

function run(item: Item): string {
  try {
    const got = verifyRegistration({
      clientDataJSON: hex(item.client), attestationObject: hex(item.att), challenge: hex(item.challenge),
      origins: new Set(item.origins), rpId: item.rp_id,
    });
    return pyJson(new Map([["ok", [Buffer.from(got.credentialId).toString("hex"), Buffer.from(got.coseKey).toString("hex"), got.signCount]]]));
  } catch (error) {
    if (error instanceof PyValueError) return pyJson(new Map([["error", ["ValueError", error.message]]]));
    return pyJson(new Map([["error", ["crash"]]]));
  }
}

test("register.ts accepts and refuses every ceremony exactly as webauthn.py does", () => {
  if (record && !live) throw new Error("Cannot re-record without the Python webauthn module");
  let cases: Ceremony[];
  if (live) {
    const root = mkdtempSync(join(tmpdir(), "nako-register-parity-"));
    try {
      const file = join(root, "cases.json");
      py("gen", file);
      const items = JSON.parse(readFileSync(file, "utf8")) as Item[];
      const expected = py("run", file).split("\n").slice(0, -1);
      expect(expected.length).toBe(items.length);
      cases = items.map((item, i) => ({ item, expected: expected[i]! }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const rendered = `[\n${cases.map(c => JSON.stringify(c)).join(",\n")}\n]\n`;
    if (record) writeFileSync(fixture, rendered);
    else if (!existsSync(fixture) || readFileSync(fixture, "utf8") !== rendered) {
      throw new Error("Python registration fixtures changed; re-record with PARITY_RECORD=1 bun test auth/register.test.ts");
    }
  } else {
    cases = JSON.parse(readFileSync(fixture, "utf8")) as Ceremony[];
  }
  for (const { item, expected } of cases) expect({ case: item.name, line: run(item) }).toEqual({ case: item.name, line: expected });
  const refused = cases.filter(({ expected }) => expected.startsWith('{"error"')).length;
  console.log(`register parity: ${cases.length} ceremonies, ${cases.length - refused} accepted and ${refused} refused, every line equal`);
});
