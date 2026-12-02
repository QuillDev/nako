/** Exact parity with Python's Hub: every scenario in cases.ts runs through the real hub.py
 * (driver.py) and the port (run.ts); every frame each socket got, every backend call and alert,
 * and the hub's state after each step must be the same text.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { scenarios } from "./cases.ts";
import { runScenario } from "./run.ts";

const fixture = join(import.meta.dir, "expected.json");

test("the hub sends the same frames, calls and state as Python's Hub in every scenario", async () => {
  const expected = JSON.parse(readFileSync(fixture, "utf8")) as string[];
  expect(expected.length).toBe(scenarios.length);
  const differ = [];
  for (const [i, scenario] of scenarios.entries()) {
    const actual = await runScenario(scenario);
    if (actual !== expected[i]) differ.push({ scenario: scenario.name, python: expected[i], bun: actual });
  }
  expect(differ).toEqual([]);
}, 120_000);
