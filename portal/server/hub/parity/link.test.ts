/** Exact parity with the Python GatewayLink: every scenario runs against the real link.py behind the
 * real loopback app (link_host.py) and against the port (link_host.ts), each with the same raw-socket
 * agents, and the two transcripts must be the same text: frames the agents got, how their sockets
 * closed, what the hub heard, what was broadcast, and the link's state after each step.
 * NAKO_PARITY_ONLY=<text> runs only the scenarios whose name contains it. */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, runScenario } from "./driver.ts";
import { linkScenarios } from "./link-scenarios.ts";

const here = import.meta.dir;
const only = process.env.NAKO_PARITY_ONLY;
const fixture = join(here, "link.expected.json");

test("the Bun link does what the Python link does in every scenario", async () => {
  const recorded = JSON.parse(readFileSync(fixture, "utf8")) as [string, string[]][];
  expect(recorded.map(([name]) => name)).toEqual(linkScenarios.map((s) => s.name));
  let scenarios = 0, lines = 0;
  const differ: unknown[] = [];
  for (const [index, scenario] of linkScenarios.entries()) {
    if (only && !scenario.name.includes(only)) continue;
    const root = mkdtempSync(join(tmpdir(), "nako-link-parity-"));
    const bunWork = join(root, "bun");
    const bunHost = new Host([process.execPath, join(here, "link_host.ts"), bunWork]);
    try {
      const expected = recorded[index]![1];
      const actual = await bunHost.start().then((host) => runScenario(host, scenario, bunWork));
      scenarios++;
      expect(actual.length, scenario.name).toBe(expected.length);
      lines += expected.length;
      expected.forEach((line, i) => {
        if (line !== actual[i]) differ.push({ scenario: scenario.name, python: line.slice(0, 700), bun: (actual[i] ?? "").slice(0, 700) });
      });
    } finally {
      await bunHost.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`link parity: ${scenarios} scenarios, ${lines} lines compared, ${lines - differ.length} equal`);
  expect(differ.slice(0, 10)).toEqual([]);
}, 600_000);
