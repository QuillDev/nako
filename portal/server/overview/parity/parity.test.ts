/** Exact parity with group_overview.py and offline.py: every case in cases.ts runs through the real
 * Python modules (driver.py) and through the port (run.ts), and each result must be the same text.
 * Needs the portal's Python (`bash scripts/setup.sh`); set NAKO_PARITY_PYTHON to use another one. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cases } from "./cases.ts";
import { runCases } from "./run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");

function driver(mode: "setup" | "run", file: string) {
  const out = Bun.spawnSync([python, "-I", join(here, "driver.py"), mode, file], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`driver.py ${mode} failed:\n${out.stderr.toString()}`);
  return out.stdout.toString();
}

test("the port gives the same output as group_overview.py and offline.py for every parity case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-overview-parity-"));
  try {
    const all = cases(join(root, "fixtures"));
    const file = join(root, "cases.json");
    writeFileSync(file, JSON.stringify(all));
    driver("setup", file);
    const expected = driver("run", file).split("\n").slice(0, -1);
    // Fixtures again from scratch, so the port starts from the same files Python did.
    driver("setup", file);
    const actual = await runCases(all);
    expect(actual.length).toBe(expected.length);
    const differ = actual.flatMap((line, i) => (line === expected[i] ? [] : [{ case: JSON.stringify(all[i]).slice(0, 400), python: expected[i]!.slice(0, 900), bun: line.slice(0, 900) }]));
    const steps = all.reduce((n, c) => n + ("scenario" in c ? c.scenario.steps.length : 1), 0);
    console.log(`overview parity: ${all.length} cases (${steps} calls) compared, ${all.length - differ.length} equal`);
    expect(differ.slice(0, 15)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
