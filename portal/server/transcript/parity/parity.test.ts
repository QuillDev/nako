/** Exact parity with the Python portal: every case in cases.ts runs through the real Python modules
 * (driver.py) and through the port (run.ts), and each result must be the same text.
 * Python's answers are recorded in expected.json.gz, its starting files in search-seeds.json.gz. */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cases } from "./cases.ts";
import { runCases, type Case } from "./run.ts";

const here = import.meta.dir;
const expectedPath = join(here, "expected.json.gz");

const seedsPath = join(here, "search-seeds.json.gz");

/** Replay Python's starting SQLite files byte for byte: rebuilding the same SQL with another
 * SQLite version changes the file header and page bytes we compare after the search. */
function setup(all: Case[], seeds: string[][]) {
  for (const [i, c] of all.entries()) {
    if (!("scenario" in c)) continue;
    mkdirSync(c.scenario.root, { recursive: true });
    for (const [j, entry] of (c.scenario.fixture as { path: string }[]).entries()) {
      mkdirSync(dirname(entry.path), { recursive: true });
      writeFileSync(entry.path, Buffer.from(seeds[i]![j]!, "base64"), { mode: 0o644 });
    }
  }
}

test("the port gives the same output as the Python portal for every parity case", () => {
  const root = mkdtempSync(join(tmpdir(), "nako-transcript-parity-"));
  try {
    const all = cases(join(root, "fixtures"));
    // Compare the same serialized output, with paths under the scratch root relative to it.
    const relativePaths = (text: string) => text.replaceAll(`${root}/`, "");
    const mask = process.umask(0o022);
    try {
      setup(all, JSON.parse(Buffer.from(Bun.gunzipSync(readFileSync(seedsPath))).toString()));
    } finally {
      process.umask(mask);
    }
    const expected = Buffer.from(Bun.gunzipSync(readFileSync(expectedPath))).toString().split("\n").slice(0, -1);
    const actual = runCases(all).map(relativePaths);
    expect(actual.length).toBe(expected.length);
    const differ = actual.flatMap((line, i) => (line === expected[i] ? [] : [{ case: JSON.stringify(all[i]).slice(0, 400), python: expected[i]!.slice(0, 600), bun: line.slice(0, 600) }]));
    console.log(`parity: ${all.length} cases compared, ${all.length - differ.length} equal`);
    expect(differ.slice(0, 15)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
