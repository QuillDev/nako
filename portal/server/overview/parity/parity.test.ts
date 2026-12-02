/** Exact parity with group_overview.py and offline.py: every case in cases.ts runs through the real
 * Python modules (driver.py) and through the port (run.ts), and each result must be the same text.
 * With the Python modules present, uses portal/.venv or NAKO_PARITY_PYTHON.
 * From portal/server: PARITY_RECORD=1 bun test overview/parity/parity.test.ts
 * PARITY_NO_PYTHON=1 uses only the recorded answers. */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cases } from "./cases.ts";
import { buildFixtures, runCases } from "./run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");

const live = process.env.PARITY_NO_PYTHON !== "1" && ["group_overview", "offline"].every(name =>
  existsSync(resolve(here, `../../../dashboard/portal/${name}.py`)));
const record = process.env.PARITY_RECORD === "1";
const fixture = join(here, "expected.json");

function driver(mode: "setup" | "run", file: string) {
  const out = Bun.spawnSync([python, "-I", join(here, "driver.py"), mode, file], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`driver.py ${mode} failed:\n${out.stderr.toString()}`);
  return out.stdout.toString();
}

test("the port gives the same output as group_overview.py and offline.py for every parity case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-overview-parity-"));
  try {
    const work = join(root, "fixtures");
    const all = cases(work);
    if (record && !live) throw new Error("Cannot re-record without the Python overview modules");
    let expected: string[];
    if (live) {
      const file = join(root, "cases.json");
      writeFileSync(file, JSON.stringify(all));
      driver("setup", file);
      expected = driver("run", file).split("\n").slice(0, -1).map(line => line.replaceAll(work, "."));
      const rendered = JSON.stringify(expected, null, 2) + "\n";
      if (record) writeFileSync(fixture, rendered);
      else if (!existsSync(fixture) || readFileSync(fixture, "utf8") !== rendered) {
        throw new Error("Python overview answers changed; re-record with PARITY_RECORD=1 bun test overview/parity/parity.test.ts");
      }
    } else {
      expected = JSON.parse(readFileSync(fixture, "utf8")) as string[];
    }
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
