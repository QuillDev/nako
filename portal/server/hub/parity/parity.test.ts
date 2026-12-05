/** Compare the recorded Python hub behavior, with the intentional changes to transcript RPCs below. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { forApp } from "../../transcript/transcript.ts";
import { scenarios } from "./cases.ts";
import { runScenario } from "./run.ts";

const fixture = join(import.meta.dir, "expected.json");

test("the paged hub preserves Python's frames and state across the recorded scenarios", async () => {
  const expected = JSON.parse(readFileSync(fixture, "utf8")) as string[];
  expect(expected.length).toBe(scenarios.length);
  const differ = [];
  for (const [i, scenario] of scenarios.entries()) {
    const actual = await runScenario(scenario);
    // Preserve the recorded frames, state and alerts. Page reads replace Python's
    // full read plus chat lookup, and a turn ending asks only for its final reply.
    const opens = scenario.steps.some(step => step.op === "call" && step.method === "open");
    if (opens) {
      const reference = JSON.parse(expected[i]!);
      reference.calls = reference.calls.flatMap((call: unknown[], j: number, calls: unknown[][]) => {
        if (call[0] === "thread") return [call[2] === false ? ["thread_status", call[1], 50, 50] : ["thread_page", call[1], null, null]];
        return call[0] === "chat_of" && calls[j-1]?.[0] === "thread" ? [] : [call];
      });
      for (const result of reference.results) {
        if (!Array.isArray(result?.messages) || result.messages.some((m: Record<string, unknown>) => "result" in m)) continue;
        Object.assign(result, { messages: result.messages.map(forApp), start: 0, cursor: 0 });
      }
      expect(JSON.parse(actual)).toEqual(reference);
    } else if (actual !== expected[i]!.replaceAll('["thread",', '["last_reply",')) {
      differ.push({ scenario: scenario.name, python: expected[i], bun: actual });
    }
  }
  expect(differ).toEqual([]);
}, 120_000);
