/** Exact parity with the Python portal: every case in cases.ts runs through the real Python modules
 * (driver.py) and through the port (run.ts), and each result must be the same text.
 * From portal/server, re-record with PARITY_RECORD=1 bun test transcript/parity/parity.test.ts.
 * Live mode uses portal/.venv (scripts/setup.sh) or NAKO_PARITY_PYTHON. PARITY_NO_PYTHON=1 forces replay. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cases } from "./cases.ts";
import { runCases, type Case } from "./run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");

function driver(mode: "setup" | "run", file: string) {
  const out = Bun.spawnSync([python, "-I", join(here, "driver.py"), mode, file], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`driver.py ${mode} failed:\n${out.stderr.toString()}`);
  return out.stdout.toString();
}

const expectedPath = join(here, "expected.json.gz");
const live = process.env.PARITY_NO_PYTHON !== "1" &&
  ["group_overview", "hub", "media", "search", "voice"].every(module => existsSync(resolve(here, `../../../dashboard/portal/${module}.py`)));
const record = process.env.PARITY_RECORD === "1";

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
    const file = join(root, "cases.json");
    if (record && !live) throw new Error("re-record requires the Python portal modules");
    // Compare the same serialized output, with paths under the scratch root relative to it.
    const relativePaths = (text: string) => text.replaceAll(`${root}/`, "");
    let liveText: string | undefined, seedText: string | undefined;
    if (live) {
      writeFileSync(file, JSON.stringify(all));
      driver("setup", file);
      seedText = JSON.stringify(all.map(c => "scenario" in c
        ? (c.scenario.fixture as { path: string }[]).map(entry => readFileSync(entry.path).toString("base64"))
        : []));
      liveText = relativePaths(driver("run", file));
      // Start from the same files again, so Python and Bun cannot affect each other's results.
      driver("setup", file);
    } else {
      const mask = process.umask(0o022);
      try {
        setup(all, JSON.parse(Buffer.from(Bun.gunzipSync(readFileSync(seedsPath))).toString()));
      } finally {
        process.umask(mask);
      }
    }
    const recorded = record ? liveText! : Buffer.from(Bun.gunzipSync(readFileSync(expectedPath))).toString();
    const expected = (liveText ?? recorded).split("\n").slice(0, -1);
    const actual = runCases(all).map(relativePaths);
    expect(actual.length).toBe(expected.length);
    const differ = actual.flatMap((line, i) => (line === expected[i] ? [] : [{ case: JSON.stringify(all[i]).slice(0, 400), python: expected[i]!.slice(0, 600), bun: line.slice(0, 600) }]));
    console.log(`parity: ${all.length} cases compared, ${all.length - differ.length} equal`);
    expect(differ.slice(0, 15)).toEqual([]);
    if (record) {
      writeFileSync(expectedPath, Bun.gzipSync(Buffer.from(liveText!)));
      writeFileSync(seedsPath, Bun.gzipSync(Buffer.from(seedText!)));
    } else if (liveText !== undefined && (liveText !== recorded ||
        seedText !== Buffer.from(Bun.gunzipSync(readFileSync(seedsPath))).toString())) {
      throw new Error("transcript fixture is stale; re-record with PARITY_RECORD=1 bun test transcript/parity/parity.test.ts");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
