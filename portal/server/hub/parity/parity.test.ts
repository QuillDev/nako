/** Exact parity with Python's Hub: every scenario in cases.ts runs through the real hub.py
 * (driver.py) and the port (run.ts); every frame each socket got, every backend call and alert,
 * and the hub's state after each step must be the same text.
 * Needs the portal's Python (`bash scripts/setup.sh`); NAKO_PARITY_PYTHON picks another one. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scenarios } from "./cases.ts";
import { runScenario } from "./run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");

test("the hub sends the same frames, calls and state as Python's Hub in every scenario", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-hub-parity-"));
  try {
    const file = join(root, "scenarios.json");
    writeFileSync(file, JSON.stringify(scenarios));
    const out = Bun.spawnSync([python, "-I", join(here, "driver.py"), file], { stdout: "pipe", stderr: "pipe" });
    if (out.exitCode !== 0) throw new Error(`driver.py failed:\n${out.stderr.toString()}`);
    const expected = out.stdout.toString().split("\n").slice(0, -1);
    expect(expected.length).toBe(scenarios.length);
    const differ = [];
    for (const [i, scenario] of scenarios.entries()) {
      const actual = await runScenario(scenario);
      if (actual !== expected[i]) differ.push({ scenario: scenario.name, python: expected[i], bun: actual });
    }
    expect(differ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
