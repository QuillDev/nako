/** Exact parity with group_overview.py and offline.py: every case in cases.ts runs through the real
 * Python modules (driver.py) and through the port (run.ts), and each result must be the same text.
 * Python's answers are recorded in expected.json. */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./cases.ts";
import { buildFixtures, runCases } from "./run.ts";

const here = import.meta.dir;
const fixture = join(here, "expected.json");

test("the port gives the same output as group_overview.py and offline.py for every parity case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-overview-parity-"));
  try {
    const work = join(root, "fixtures");
    const all = cases(work);
    const expected = JSON.parse(readFileSync(fixture, "utf8")) as string[];
    // Start the port with a fresh copy of every scenario's files.
    buildFixtures(all);
    const actual = (await runCases(all)).map(line => line.replaceAll(work, "."));
    expect(expected.length).toBe(all.length);
    expect(actual.length).toBe(expected.length);
    const differ = actual.flatMap((line, i) => (line === expected[i] ? [] : [{ case: JSON.stringify(all[i]).slice(0, 400), python: expected[i]!.slice(0, 900), bun: line.slice(0, 900) }]));
    const steps = all.reduce((n, c) => n + ("scenario" in c ? c.scenario.steps.length : 1), 0);
    console.log(`overview parity: ${all.length} cases (${steps} calls) compared, ${all.length - differ.length} equal`);
    expect(differ.slice(0, 15)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
