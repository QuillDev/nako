/** Exact parity with server.py's group handlers and local_api.py: every case in cases.ts runs through
 * the real Python handlers (driver.py) and through routes/groups.ts and routes/local.ts (run.ts),
 * with the same scripted hub; each step's status, headers, body and hub calls must be the same text,
 * and so must the stored rows afterwards. Needs the portal's Python (`bash scripts/setup.sh`); set
 * NAKO_PARITY_PYTHON to use another one.
 * From portal/server: PARITY_RECORD=1 bun test routes/parity/parity.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./cases.ts";
import { dumpCase, runCase, setupCase } from "./run.ts";
import { recorded } from "./recorded.ts";



test("the group and loopback routes answer as server.py and local_api.py do", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-groups-parity-"));
  try {
    const all = cases();
    const bunWork = join(root, "bun");
    const relative = (line: string, work: string) => line.replaceAll(work, ".");
    const answers = recorded<{ steps: string[]; rows: string }>("parity");
    expect(answers.length).toBe(all.length);
    const expected = answers.flatMap((answer) => answer.steps);
    const expectedRows = answers.map((answer) => answer.rows);
    const actual: string[] = [], actualRows: string[] = [];
    for (const [i, c] of all.entries()) {
      const where = join(bunWork, String(i));
      setupCase(c, where);
      actual.push(...(await runCase(i, c, where)).map((line) => relative(line, bunWork)));
      actualRows.push(dumpCase(where));
    }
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
