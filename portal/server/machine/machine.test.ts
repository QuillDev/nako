// Parity with the Python machine modules: every case in parity/cases.ts runs through the real Python
// (parity/driver.py) and through the port (parity/run.ts) in the same fresh directory, and each
// result line must be the same text. Needs portal/.venv (scripts/setup.sh) or NAKO_PARITY_PYTHON.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ALL_CASES as CASES } from "./parity/cases.ts";
import { runCases } from "./parity/run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../.venv/bin/python");

test("the machine port gives the same results as the Python modules on every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-machine-parity-"));
  try {
    const file = join(root, "cases.json");
    writeFileSync(file, JSON.stringify(CASES));
    const out = Bun.spawnSync([python, "-I", join(here, "parity/driver.py"), file, join(root, "work")], { stdout: "pipe", stderr: "pipe" });
    if (out.exitCode !== 0) throw new Error(`driver.py failed:\n${out.stderr.toString()}`);
    const expected = out.stdout.toString().split("\n").slice(0, -1);
    const actual = await runCases(CASES, join(root, "work"), python);
    expect(actual.length).toBe(CASES.length);
    actual.forEach((line, i) => expect(line).toBe(expected[i]!));
    console.log(`machine parity: ${CASES.length} cases equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
