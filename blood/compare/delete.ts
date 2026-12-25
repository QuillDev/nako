/** Deletes every third chat with the TypeScript store, to compare with delete.blood on a copy of the same database. */
import "./offline.ts";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
const db = await openDatabase(process.argv[2]!);
const store = new SessionStore(db);
const ids = (await db.db.selectFrom("sessions").select("id").orderBy("id").execute()).map(r => r.id);
for (let i = 0; i < ids.length; i += 3) {
  const s = await store.getSession(ids[i]!);
  if (!s) continue;
  const done = await store.deleteChat(s, process.argv[3]!);
  console.log(JSON.stringify([ids[i], done.ids.toSorted(), done.files.toSorted()]));
}
await db.close();
