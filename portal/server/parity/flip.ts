/** Writes the flip's route table: routes.json with every row Bun now serves with the hub behind it
 * marked native, the loopback `/gateway` included, which is what turns the flip on in front-main.ts.
 *
 *     bun portal/server/parity/flip.ts <out.json>
 *
 * Then run the harness with it: `.venv/bin/python -I server/parity/harness.py --routes <out.json>`. */
import type { Route } from "../front.ts";

/** The public rows flip.ts serves (routes/sessions.ts and routes/groups.ts). */
const PUBLIC = new Set([
  "/api/sessions", "/api/sessions/{session}",
  "/api/sessions/{session}/group", "/api/groups", "/api/groups/{group}", "/api/groups/{group}/overview",
  "/api/groups/{group}/spawn", "/api/groups/{group}/broadcast", "/api/groups/{group}/archive-idle", "/api/groups/{group}/remove",
]);
const SERVED = new Set(["GET", "HEAD", "POST", "DELETE"]);

const out = process.argv[2];
if (!out) throw new Error("Usage: bun parity/flip.ts <out.json>");
const table: Route[] = await Bun.file(new URL("routes.json", import.meta.url).pathname).json();
// Methods the ported handlers answer, per public path (a POST /api/sessions is still Python's create).
const publicMethods: Record<string, string[]> = {
  "/api/sessions": ["GET", "HEAD"],
  "/api/sessions/{session}": ["GET", "HEAD"],
};
const flipped = table.map((route) => {
  const local = route.listener === "local" && SERVED.has(route.method);
  const pub = route.listener === "public" && PUBLIC.has(route.path) && (publicMethods[route.path] ?? ["GET", "HEAD", "POST"]).includes(route.method);
  return local || pub ? { ...route, mode: "native" as const } : route;
});
await Bun.write(out, `${JSON.stringify(flipped, null, 1)}\n`);
console.log(`${flipped.filter((r, i) => r.mode !== table[i]!.mode).length} rows flipped`);
