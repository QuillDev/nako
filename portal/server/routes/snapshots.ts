import { teamWorkspaceEnabled } from "../../../agent/src/state.ts";
import { ShareSnapshot, SnapshotQuery } from "../contracts/identity.ts";
import { httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";

export function snapshotRoutes(store: Store, origin: Origin, stateDb: StateDbPool, home: () => string): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const authorize = async (request: Request) => {
    const { role } = store.account(requireLogin(store, request, cookie));
    const { sessions, snapshots } = await stateDb.get();
    if (role !== "owner" && (role !== "admin" || await teamWorkspaceEnabled(sessions))) throw httpError(403, "Admin access required");
    return snapshots;
  };
  return {
    "GET /api/snapshots": async request => {
      const snapshots = await authorize(request);
      const { q } = readQuery(request, SnapshotQuery);
      return json(await snapshots.list(home(), q?.trim() ?? ""));
    },
    "POST /api/snapshots": async request => {
      const item = await readBody(request, ShareSnapshot);
      const snapshots = await authorize(request);
      const result = await snapshots.share(home(), item);
      if (result === "missing") throw httpError(404, "No cached document or Slack thread found");
      if (result === "oversize") throw httpError(413, "This snapshot exceeds 200 KiB");
      return json({ published: item.published });
    },
  };
}
