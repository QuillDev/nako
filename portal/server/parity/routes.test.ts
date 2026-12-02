// From portal/server: PARITY_RECORD=1 bun test parity/routes.test.ts
// PARITY_NO_PYTHON=1 uses the recorded Python inventory without starting Python.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Route } from "../front.ts";

const here = import.meta.dir;
const portal = join(here, "..", "..");
const fixture = join(here, "route-inventory.expected.json");
const live = process.env.PARITY_NO_PYTHON !== "1" && existsSync(join(portal, "dashboard", "portal", "server.py"));
const record = process.env.PARITY_RECORD === "1";

test("every route the Python portal serves is in the route table, marked forwarded or native", async () => {
  if (record && !live) throw new Error("Cannot re-record without the Python portal");
  let python: Omit<Route, "mode">[];
  if (live) {
    const interpreter = process.env.NAKO_PARITY_PYTHON ?? join(portal, ".venv", "bin", "python");
    const run = Bun.spawnSync([interpreter, join(here, "routes.py")], { cwd: portal, stderr: "inherit" });
    expect(run.exitCode).toBe(0);
    python = JSON.parse(run.stdout.toString());
    const text = `[\n${python.map((route) => JSON.stringify(route)).join(",\n")}\n]\n`;
    if (record) writeFileSync(fixture, text);
    else if (!existsSync(fixture) || readFileSync(fixture, "utf8") !== text) {
      throw new Error("Python route inventory changed; re-record with PARITY_RECORD=1 bun test parity/routes.test.ts");
    }
  } else {
    python = JSON.parse(readFileSync(fixture, "utf8"));
  }
  expect(python.length).toBeGreaterThan(0);
  const table: Route[] = await Bun.file(join(here, "routes.json")).json();
  const listed = new Map(table.map((route) => [`${route.listener} ${route.method} ${route.path}`, route]));
  const missing = python.filter((route) => !listed.has(`${route.listener} ${route.method} ${route.path}`));
  // Refresh with `.venv/bin/python server/parity/routes.py --write` from portal/.
  expect(missing).toEqual([]);
  for (const route of python) {
    const row = listed.get(`${route.listener} ${route.method} ${route.path}`)!;
    expect([row.pattern, row.mode === "forwarded" || row.mode === "native"]).toEqual([route.pattern, true]);
  }
});
