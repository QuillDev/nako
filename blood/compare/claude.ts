/** Runs one scenario of claude.py through the TypeScript Claude client, to compare with `claude` in claude.blood. claude.py puts a fake `claude` on PATH. */
import "./offline.ts";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { AuthLoader } from "../../agent/src/providers/auth.ts";
import { ClaudeCliClient } from "../../agent/src/providers/claude-cli.ts";
const [file, home] = process.argv.slice(2) as [string, string];
const db = await openDatabase(":memory:"), store = new SessionStore(db);
const { steps, kv, locked } = await Bun.file(file).json();
const clients = [false, true].map(only => new ClaudeCliClient(new AuthLoader({ rootHome: home }), "claude", store, undefined, only));
for (const [k, v] of Object.entries(kv ?? {})) await store.setKv(k, v as string);
for (const step of steps) {
  if (step.state) await Bun.write(home + "/state.json", JSON.stringify(step.state));
  const stop = new AbortController(), events: unknown[] = [], started = Date.now();
  if (step.stop) setTimeout(() => stop.abort(), step.stop);
  let error: unknown = null, done = 0;
  try {
    for await (const e of clients[locked ? 1 : 0]!.stream({ ...step.request, signal: stop.signal })) { events.push(e); if (e.type === "done") done = Date.now() - started; }
  } catch (e: any) { error = stop.signal.aborted ? "stopped" : [e.name === "ProviderHttpError" ? e.status : 0, e.message]; }
  const saved = (await db.db.selectFrom("kv").selectAll().where("key", "like", "claude_%").orderBy("key").execute()).map(r => [r.key, r.value]);
  console.log(JSON.stringify([events, error, saved, done || Date.now() - started]));
}
process.exit(0);
