/** Recorded group and loopback HTTP behavior. Local status now requests a bounded transcript window. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./cases.ts";
import { dumpCase, runCase, setupCase } from "./run.ts";
import { pyJson } from "../../store/python.ts";
import { recorded } from "./recorded.ts";



test("the group and loopback routes answer as server.py and local_api.py do", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-groups-parity-"));
  try {
    const all = cases();
    const bunWork = join(root, "bun");
    const relative = (line: string, work: string) => line.replaceAll(work, ".");
    const answers = recorded<{ steps: string[]; rows: string }>("parity");
    expect(answers.length).toBe(all.length);
    const expected = answers.flatMap((answer, i) => answer.steps.map((line, j) => {
      const entry = JSON.parse(line);
      const step = all[i]!.steps[j];
      if (!step || !("path" in step) || !entry.calls.some((c: unknown[]) => c[0] === "open")) return line;
      const q = new URL(step.path, "http://fixture").searchParams;
      const bound = (name: string, fallback: number, min: number) => Math.max(min, Math.min(50, Number(q.get(name) ?? fallback)));
      const last = bound("last", 4, 1), tools = bound("tools", 0, 0);
      // The local response is unchanged. Invalid bounds now fail before reading the chat.
      entry.calls = entry.calls.flatMap((c: unknown[]) => c[0] !== "open" ? [c] :
        Number.isFinite(last + tools) ? [["threadStatus", c[1], last, tools]] : []);
      return pyJson(entry);
    }));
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
