import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Route } from "../front.ts";

const portal = join(import.meta.dir, "..", "..");

test("every route the Python portal serves is in the route table, marked forwarded or native", async () => {
  const run = Bun.spawnSync([join(portal, ".venv", "bin", "python"), join(import.meta.dir, "routes.py")], { cwd: portal, stderr: "inherit" });
  expect(run.exitCode).toBe(0);
  const python: Omit<Route, "mode">[] = JSON.parse(run.stdout.toString());
  const table: Route[] = await Bun.file(join(import.meta.dir, "routes.json")).json();
  const listed = new Map(table.map((route) => [`${route.listener} ${route.method} ${route.path}`, route]));
  const missing = python.filter((route) => !listed.has(`${route.listener} ${route.method} ${route.path}`));
  // Refresh with `.venv/bin/python server/parity/routes.py --write` from portal/.
  expect(missing).toEqual([]);
  for (const route of python) {
    const row = listed.get(`${route.listener} ${route.method} ${route.path}`)!;
    expect([row.pattern, row.mode === "forwarded" || row.mode === "native"]).toEqual([route.pattern, true]);
  }
});
