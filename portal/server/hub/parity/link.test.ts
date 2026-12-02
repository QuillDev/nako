/** Exact parity with the Python GatewayLink: every scenario runs against the real link.py behind the
 * real loopback app (link_host.py) and against the port (link_host.ts), each with the same raw-socket
 * agents, and the two transcripts must be the same text: frames the agents got, how their sockets
 * closed, what the hub heard, what was broadcast, and the link's state after each step.
 * Needs the portal's Python (`bash scripts/setup.sh`); set NAKO_PARITY_PYTHON to use another one. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Host, runScenario } from "./driver.ts";
import { linkScenarios } from "./link-scenarios.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../../.venv/bin/python");
const only = process.env.NAKO_PARITY_ONLY;

test("the Bun link does what the Python link does in every scenario", async () => {
  const scenarios = linkScenarios.filter((s) => !only || s.name.includes(only));
  let lines = 0;
  const differ: unknown[] = [];
  for (const scenario of scenarios) {
    const root = mkdtempSync(join(tmpdir(), "nako-link-parity-"));
    const works = [join(root, "py"), join(root, "bun")];
    const hosts = [
      new Host([python, "-I", join(here, "link_host.py"), works[0]!]),
      new Host([process.execPath, join(here, "link_host.ts"), works[1]!]),
    ];
    try {
      const [expected, actual] = await Promise.all(hosts.map(async (host, i) => runScenario(await host.start(), scenario, works[i]!)));
      lines += expected!.length;
      expected!.forEach((line, i) => {
        if (line !== actual![i]) differ.push({ scenario: scenario.name, python: line.slice(0, 700), bun: (actual![i] ?? "").slice(0, 700) });
      });
    } finally {
      await Promise.all(hosts.map((host) => host.stop()));
      rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`link parity: ${scenarios.length} scenarios, ${lines} lines compared, ${lines - differ.length} equal`);
  expect(differ.slice(0, 10)).toEqual([]);
}, 600_000);
