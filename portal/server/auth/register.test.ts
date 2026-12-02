// Parity with Python's webauthn.verify_registration: register_driver.py builds every ceremony once
// (with the tests' own CBOR encoder), runs it through webauthn.py, and register.ts must say the same
// thing for the same bytes: the stored id, key bytes and counter, or the same refusal message.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PyValueError } from "../pyjson.ts";
import { pyJson } from "../store/python.ts";
import { verifyRegistration } from "./register.ts";

const here = import.meta.dir;
const fixture = join(here, "register-expected.json");

type Item = { name: string; client: string; att: string; challenge: string; origins: string[]; rp_id: string };

type Ceremony = { item: Item; expected: string };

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
  const cases = JSON.parse(readFileSync(fixture, "utf8")) as Ceremony[];
  for (const { item, expected } of cases) expect({ case: item.name, line: run(item) }).toEqual({ case: item.name, line: expected });
  const refused = cases.filter(({ expected }) => expected.startsWith('{"error"')).length;
  console.log(`register parity: ${cases.length} ceremonies, ${cases.length - refused} accepted and ${refused} refused, every line equal`);
});
