import "./offline.ts";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { readThreadPage, readThreadStatus } from "../../agent/src/transcript/thread-page.ts";
import { forApp } from "../../agent/src/transcript/transcript.ts";
const db = await openDatabase(process.argv[2]!);
const store = new SessionStore(db);
const ids = (await db.db.selectFrom("sessions").select("id").orderBy("id").execute()).map(r => r.id);
const out = (tag: string, id: string, p: any) => console.log(JSON.stringify([tag, id, p.title, p.source, p.cursor ?? null, p.next ?? null, p.refreshFrom ?? null, p.last_active, p.messages.map(forApp)]));
for (const id of ids) {
  const s = (await store.getSession(id))!;
  let before: number | null = null, n = 0;
  do { const p = await readThreadPage(store, s, before, null); out("back", id, p); before = p.cursor; } while (before && ++n < 40);
  let since: number | null = 1; n = 0;
  while (since && n++ < 40) { const p = await readThreadPage(store, s, null, since); out("fwd", id, p); since = p.next ?? null; }
  out("status", id, await readThreadStatus(store, s, 6, 4));
}
for (const shell of [true, false]) { let b: number | null = null; do { const e = await store.agentErrors("default", b, shell); console.log(JSON.stringify(["errors", e.before, e.errors])); b = e.before; } while (b); }
for (const q of ["blood", "deploy", "the page", "error"]) console.log(JSON.stringify(["search", q, await store.searchPortalSessions(q)]));
await db.close();
