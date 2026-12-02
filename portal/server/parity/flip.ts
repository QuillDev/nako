/** Writes the flip's route table: routes.json with every row Bun now serves with the hub behind it
 * marked native, the loopback `/gateway` included, which is what turns the flip on in front-main.ts.
 *
 *     bun portal/server/parity/flip.ts <out.json>
 *
 * Then run the harness with it: `.venv/bin/python -I server/parity/harness.py --routes <out.json>`. */
import type { Route } from "../front.ts";

/** The public rows flip.ts serves (routes/sessions.ts, messages.ts, misc.ts, changes.ts, ws.ts, owner.ts and groups.ts), every method. */
const PUBLIC = new Set([
  "/api/sessions", "/api/sessions/{session}",
  // routes/sessions.ts sessionWriteRoutes (#170) and routes/messages.ts (#172)
  "/api/sessions/{session}/model", "/api/sessions/{session}/processes", "/api/sessions/{session}/processes/{process}/log",
  "/api/sessions/{session}/command", "/api/sessions/{session}/stop", "/api/sessions/{session}/archive",
  "/api/sessions/{session}/pin", "/api/sessions/{session}/title", "/api/sessions/{session}/votes",
  "/api/sessions/{session}/prs", "/api/requests/{request}", "/api/sessions/{session}/messages",
  // routes/misc.ts (#176)
  "/api/model", "/api/signoff", "/api/prs", "/api/machine-load", "/api/voice/speak", "/api/voice/providers/{provider}/options",
  "/api/sessions/{session}/meta",
  // routes/changes.ts (#177)
  "/api/mcp/catalog/{name}/install", "/api/mcp/servers", "/api/mcp/servers/{name}/enabled", "/api/mcp/servers/{name}/remove",
  "/api/mcp/servers/{name}/tools", "/api/mcp/servers/{name}/signin", "/api/mcp/signin/{flow}", "/api/mcp/signin/{flow}/cancel",
  "/api/providers/{slug}/key", "/api/providers/{slug}/remove", "/api/providers/{slug}/signin", "/api/providers/{slug}/signin/{session}",
  "/api/providers/{slug}/accounts/signin/{attempt}", "/api/providers/{slug}/accounts/signin/{attempt}/code",
  "/api/providers/{slug}/accounts/{account}/remove", "/api/secrets/{name}", "/api/secrets/{name}/remove",
  // fileRoutes and loginRoutes (#178)
  "/api/file", "/api/logout", "/api/passkeys/{id}/remove",
  // routes/owner.ts (#179)
  "/api/me", "/api/backend", "/api/gateway/restart", "/api/profile",
  // routes/ws.ts socketRoutes
  "/ws",
  "/api/sessions/{session}/group", "/api/groups", "/api/groups/{group}", "/api/groups/{group}/overview",
  "/api/groups/{group}/spawn", "/api/groups/{group}/broadcast", "/api/groups/{group}/archive-idle", "/api/groups/{group}/remove",
]);
const SERVED = new Set(["GET", "HEAD", "POST", "DELETE"]);

const out = process.argv[2];
if (!out) throw new Error("Usage: bun parity/flip.ts <out.json>");
const table: Route[] = await Bun.file(new URL("routes.json", import.meta.url).pathname).json();
const publicMethods: Record<string, string[]> = {};
const flipped = table.map((route) => {
  const local = route.listener === "local" && SERVED.has(route.method);
  const pub = route.listener === "public" && PUBLIC.has(route.path) && (publicMethods[route.path] ?? ["GET", "HEAD", "POST"]).includes(route.method);
  return local || pub ? { ...route, mode: "native" as const } : route;
});
await Bun.write(out, `${JSON.stringify(flipped, null, 1)}\n`);
console.log(`${flipped.filter((r, i) => r.mode !== table[i]!.mode).length} rows flipped`);
