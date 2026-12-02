/** Exact parity with the Python GatewayLink: every scenario runs against the real link.py behind the
 * real loopback app (link_host.py) and against the port (link_host.ts), each with the same raw-socket
 * agents, and the two transcripts must be the same text: frames the agents got, how their sockets
 * closed, what the hub heard, what was broadcast, and the link's state after each step.
 * Needs the portal's Python (`bash scripts/setup.sh`); set NAKO_PARITY_PYTHON to use another one.
 * From portal/server: PARITY_RECORD=1 bun test hub/parity/link.test.ts
 * PARITY_NO_PYTHON=1 uses the recorded answers without starting Python. */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Host, runScenario } from "./driver.ts";
import { linkScenarios } from "./link-scenarios.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");
const only = process.env.NAKO_PARITY_ONLY;
const live = process.env.PARITY_NO_PYTHON !== "1" && ["link", "server", "store"].every((name) =>
  existsSync(resolve(here, `../../../dashboard/portal/${name}.py`)));
const record = process.env.PARITY_RECORD === "1";
const fixture = join(here, "link.expected.json");
const rerecord = "re-record with PARITY_RECORD=1 bun test hub/parity/link.test.ts";

test("the Bun link does what the Python link does in every scenario", async () => {
  if (record && (!live || only)) throw new Error("Re-recording needs Python and all link scenarios (unset NAKO_PARITY_ONLY)");
  if (!record && !existsSync(fixture)) throw new Error(`Link fixture missing; ${rerecord}`);
  const recorded = record ? [] : JSON.parse(readFileSync(fixture, "utf8")) as [string, string[]][];
  if (!record && JSON.stringify(recorded.map(([name]) => name)) !== JSON.stringify(linkScenarios.map((s) => s.name))) {
    throw new Error(`Link scenario list changed; ${rerecord}`);
  }
  const answers: [string, string[]][] = [];
  let lines = 0;
  const differ: unknown[] = [];
  for (const [index, scenario] of linkScenarios.entries()) {
    if (only && !scenario.name.includes(only)) continue;
    const root = mkdtempSync(join(tmpdir(), "nako-link-parity-"));
    const pyWork = join(root, "py"), bunWork = join(root, "bun");
    const bunHost = new Host([process.execPath, join(here, "link_host.ts"), bunWork]);
    let pyHost: Host | undefined;
    try {
      if (live) pyHost = new Host([python, "-I", join(here, "link_host.py"), pyWork]);
      const [expected, actual] = await Promise.all([
        pyHost ? pyHost.start().then((host) => runScenario(host, scenario, pyWork)) : recorded[index]![1],
        bunHost.start().then((host) => runScenario(host, scenario, bunWork)),
      ]);
      if (live && !record && JSON.stringify(expected) !== JSON.stringify(recorded[index]![1])) {
        throw new Error(`Python link answers changed for ${scenario.name}; ${rerecord}`);
      }
      answers.push([scenario.name, expected]);
      expect(actual.length, scenario.name).toBe(expected.length);
      lines += expected.length;
      expected.forEach((line, i) => {
        if (line !== actual[i]) differ.push({ scenario: scenario.name, python: line.slice(0, 700), bun: (actual[i] ?? "").slice(0, 700) });
      });
    } finally {
      await Promise.all([bunHost.stop(), pyHost?.stop()]);
      rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`link parity: ${answers.length} scenarios, ${lines} lines compared, ${lines - differ.length} equal`);
  expect(differ.slice(0, 10)).toEqual([]);
  if (record) writeFileSync(fixture, `[\n${answers.map((row) => JSON.stringify(row)).join(",\n")}\n]\n`);
}, 600_000);
