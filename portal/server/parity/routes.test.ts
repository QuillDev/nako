// The route inventory the Python portal served, recorded in route-inventory.expected.json, must all be in routes.json.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Route = { listener: "public" | "local"; method: string; path: string; pattern: string; mode: "native" };

const here = import.meta.dir;
const fixture = join(here, "route-inventory.expected.json");

test("every route the Python portal serves is in the route table, answered natively", async () => {
  const python: Omit<Route, "mode">[] = JSON.parse(readFileSync(fixture, "utf8"));
  expect(python.length).toBeGreaterThan(0);
  const table: Route[] = await Bun.file(join(here, "routes.json")).json();
  const listed = new Map(table.map((route) => [`${route.listener} ${route.method} ${route.path}`, route]));
  const missing = python.filter((route) => !listed.has(`${route.listener} ${route.method} ${route.path}`));
  expect(missing).toEqual([]);
  for (const route of python) {
    const row = listed.get(`${route.listener} ${route.method} ${route.path}`)!;
    expect([row.pattern, row.mode]).toEqual([route.pattern, "native"]);
  }
});
