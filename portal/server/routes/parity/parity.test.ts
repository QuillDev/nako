/** Exact parity with server.py's group handlers and local_api.py: every case in cases.ts runs through
 * the real Python handlers (driver.py) and through routes/groups.ts and routes/local.ts (run.ts),
 * with the same scripted hub; each step's status, headers, body and hub calls must be the same text,
 * and so must the stored rows afterwards. Needs the portal's Python (`bash scripts/setup.sh`); set
 * NAKO_PARITY_PYTHON to use another one. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cases } from "./cases.ts";
import { runCase } from "./run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");

function driver(...args: string[]) {
  const out = Bun.spawnSync([python, "-I", join(here, "driver.py"), ...args], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`driver.py ${args[0]} failed:\n${out.stderr.toString()}`);
  return out.stdout.toString().split("\n").slice(0, -1);
}

test("the group and loopback routes answer as server.py and local_api.py do", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-groups-parity-"));
  try {
    const all = cases();
    const file = join(root, "cases.json");
    writeFileSync(file, JSON.stringify(all));
    driver("setup", file, join(root, "py"));
    const expected = driver("run", file, join(root, "py"));
    const expectedRows = driver("dump", join(root, "py"), String(all.length));
    driver("setup", file, join(root, "bun"));
    const actual: string[] = [];
    for (const [i, c] of all.entries()) actual.push(...(await runCase(i, c, join(root, "bun", String(i)))));
    const actualRows = driver("dump", join(root, "bun"), String(all.length));
    const differ = actual.flatMap((line, i) => (line === expected[i] ? [] : [{ case: all[JSON.parse(line).case]!.name, python: expected[i]?.slice(0, 1200), bun: line.slice(0, 1200) }]));
    const rows = actualRows.flatMap((line, i) => (line === expectedRows[i] ? [] : [{ case: all[i]!.name, python: expectedRows[i]?.slice(0, 800), bun: line.slice(0, 800) }]));
    console.log(`groups/loopback parity: ${all.length} cases, ${expected.length} steps, ${expected.length - differ.length} equal, stored rows ${all.length - rows.length}/${all.length} equal`);
    expect(actual.length).toBe(expected.length);
    expect(differ.slice(0, 8)).toEqual([]);
    expect(rows).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
