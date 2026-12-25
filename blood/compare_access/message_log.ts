/**
 * Replays made-up log lookups through the TypeScript and Blood `message_log` tools and compares the whole answer.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/:
 *   bun compare_access/message_log.ts /tmp/log.jsonl 3000 && blood run --release nako_compare_access.main -- /tmp/log.jsonl
 *
 * Every person and message is invented. Slack is a stand-in that reports what it was asked for.
 */
import "../compare/offline.ts";
import { writeFileSync } from "node:fs";
import { load } from "./checkout.ts";
const { openDatabase } = await load("agent/src/db/database.ts");
const { SessionStore } = await load("agent/src/db/sessions.ts");
const { ToolRegistry } = await load("agent/src/tools/registry.ts");
const { createMessageLogTools } = await load("portal/server/gateway/tools/message-log.ts");

let seed = Number(process.argv[4] ?? 51);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const KINDS = ["message", "edited", "deleted", "decision", "sent", "reaction_added", "reaction_removed"];
const TEXTS = ["Blue posters?", "COUNT orders", "é “q” 😀", "", "50% off_now", "long 😀 ".repeat(900), null];
const out: string[] = [], tally: Record<string, number> = {};

for (let n = Number(process.argv[3] ?? 3000); n > 0; n--) {
  const store = new SessionStore(await openDatabase(":memory:")), db = store.db;
  for (let i = Math.floor(rnd() * 14); i > 0; i--) await db.insertInto("platform_events").values({
    at: pick([100, 100.5, 101, 102.25, 99]), profile: chance(.95) ? "default" : "other", platform: pick(["slack", "slack", "slack", "discord", "github"]), kind: pick([...KINDS, "context_item"]), channel: pick(["C1", "C1", "C2"]),
    message_id: pick(["1.0", "2.0", null]), thread_id: pick(["1.0", "7.0", null]), user_id: pick(["UA", "UB", null]), user_name: pick(["Mira", null]), text: pick(TEXTS), detail: pick(["replied", null]), reason: pick(["why", null]),
    target_id: pick(["1.0", null]), session_id: pick(["s1", null]), raw: chance(.2) ? "{}" : null, backfilled: chance(.2) ? 1 : 0,
  } as any).execute();
  const events = await db.selectFrom("platform_events").selectAll().execute();
  const args: any = {
    ...(chance(.7) && { platform: pick(["slack", "slack", "discord"]) }), ...(chance(.6) && { channel: pick(["C1", "C2", "C3", ""]) }), ...(chance(.25) && { thread: pick(["1.0", "7.0", "9.0", ""]) }),
    ...(chance(.15) && { message_id: pick(["1.0", "2.0", ""]) }), ...(chance(.15) && { user: pick(["UA", ""]) }), ...(chance(.2) && { kinds: chance(.2) ? [] : KINDS.filter(() => chance(.5)) }),
    ...(chance(.2) && { text: pick(["POSTERS", "%", "_", "É", "count"]) }), ...(chance(.15) && { since: pick([100, 100.5]) }), ...(chance(.15) && { until: pick([101, 100.5]) }),
    ...(chance(.2) && { before: pick([1, 3, 5, 999]) }), limit: pick([1, 2, 3, 50, 50, 200]),
  };
  const registry = new ToolRegistry();
  registry.registerAll(createMessageLogTools(store, async (channel, thread, limit) => [channel, thread ?? null, limit]));
  const want: any = await registry.call("message_log", args, {} as any);
  const kind = want.error ? "refused" : want.source === "slack" ? "slack" : want.before ? "more" : want.rows.length ? "rows" : "none"; tally[kind] = (tally[kind] ?? 0) + 1;
  // Blood hands back an empty thread as missing.
  if (want.source === "slack" && want.messages[1] === "") want.messages[1] = null;
  out.push(JSON.stringify({ kind: "message_log", events, args, want: [JSON.stringify(want)] }));
}
writeFileSync(process.argv[2]!, out.join("\n"));
console.log(tally);
