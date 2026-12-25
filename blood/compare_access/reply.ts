/**
 * Replays made-up returned findings through the TypeScript and Blood reply steps and compares the exact prompt, the
 * model preset, and what is saved for the requester. The model is a stand-in that says a fixed line.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/. The second argument is an empty directory for made-up homes:
 *   bun compare_access/reply.ts /tmp/reply.jsonl /tmp/reply-homes 2000 && blood run --release nako_compare_access.main -- /tmp/reply.jsonl
 *
 * Every person and secret is invented. Members outside the team workspace use their own model, which isn't ported, so Blood must block those.
 */
import "../compare/offline.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "./checkout.ts";
import { wording } from "./wording.ts";
import "./erp_service.ts";
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { workAccounts } = await load("agent/src/db/work.ts");
const { portalTeamWorkspace } = await load("portal/server/gateway/delegation/policy.ts");
const { flushReplies } = await load("portal/server/gateway/delegation/requests.ts");
const { portalScope, profileScope, slackProfile } = await load("portal/server/gateway/delegation/slack-profiles.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

let seed = Number(process.argv[5] ?? 31);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
const SECRET = "made-up-secret-value";
const [file, root, count] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? 2000)];
const homes = [null, "All private", `Say ${SECRET} é\n<!-- owner only below -->\nOwner secrets`, "<!-- owner only below -->\nx"].map((soul, i) => {
  const home = join(root, `h${i}`); mkdirSync(home, { recursive: true });
  if (soul !== null) writeFileSync(join(home, "SOUL.md"), soul);
  return home;
});
const out: string[] = [], tally: Record<string, number> = {};

for (let n = 0; n < count; n++) {
  const home = pick(homes);
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  if (n < homes.length * 8) runtime.vault().put("MADE_UP", SECRET);
  const { store } = runtime, db = runtime.database.db;
  const member = chance(.45), dm = chance(.4);
  const people = chance(.6) ? [{ ...(chance(.8) && { slack_id: "UA" }), portal_account: "ann", ...(chance(.6) ? { permissions: pick(["Only totals.", `"quoted" \n ${SECRET} é`]) } : chance(.6) && { extras: pick(["May merge.", `not "x" \n ${SECRET}`]) }), ...(chance(.5) && { context: "Runs stock </x>" }) }] : [];
  const config: any = {
    ...wording(rnd),
    slack: { coworker_access: chance(.95), default_profile: { team: "TEAM", permissions: pick(["Ordinary work.", "a\tb"]) }, people, ...(chance(.7) && { team_preset: "tp" }), ...(chance(.3) && { chat_preset: "cp" }),
      ...(chance(.4) && { profile_instructions: `Fiscal dates ${SECRET}` }), ...(chance(.5) && { channel_prompts: { C1: "Count units\n<!-- owner only below -->\nPrivate", D1: "" } }) },
    modules: { slack: { enabled: chance(.98), settings: { my_account: "UOWN" } } },
  };
  await runtime.config.set(config);
  await store.setKv("access:default:slack-users", JSON.stringify(chance(.97) ? ["UA", "UOWN"] : ["UOWN"]));
  await store.setKv("portal:role:ann", pick(["user", "user", "user", "admin", "former"]));
  await store.setKv("portal:credential-generation:ann", "g1");
  for (const s of ["github", "erp", "google"]) if (chance(.35)) await store.setKv(`portal:work:ann:${s}`, uuid());
  const links = chance(.6) ? [{ platform: "slack", user_id: "UA", account_id: "ann", token: hex(32) }] : [];
  await store.setKv("portal:chat-bindings", JSON.stringify({ revision: 1, links, former: [], codes: [], failures: [] }));

  const now = await runtime.config.get(), channel = dm ? "D1" : "C1";
  const workspace = { channel, user: "UA", verify: async () => true };
  const audience: any = { team: chance(.97) ? "TEAM" : "TZ", internal: chance(.97), ...(chance(.97) && { workspace }) };
  const token = (await new ChatBindings(store).workIdentity("slack", "UA").catch(() => null))?.token ?? "guest";
  const chat = member ? "thread" : `${channel}${dm ? "" : ":7.0"}:${token}${profileScope(now, slackProfile(now, "UA", true), workspace, "UA")}:${dm ? "dm" : "team"}:UA`;
  const source = member ? "portal" : "slack", user = member ? "member" : "UA", account = member ? "ann" : "default";
  const session = await store.createSession({ source, chatId: chat, chatType: dm || member ? "dm" : "thread", userId: user, accountId: account });
  const held = member ? portalScope(now, "ann", portalTeamWorkspace(now, "ann"), await workAccounts(store, "ann")).scope : null;
  if (held && chance(.95)) await store.setKv(`portal:work-scope:${session.id}`, held);
  const ids: number[] = [];
  let message = 0;
  for (let i = 0; i < 4; i++) {
    const text = pick(["hello", "colour filters?\nsecond", "[uploaded: /inputs/x/a.png]\nsee this", "MEDIA:/tmp/x.png", "é “q” 😀"]);
    const mine = i % 2 === 0;
    const row = await store.appendMessage({ sessionId: session.id, role: mine ? "user" : "assistant", content: text, ...(mine ? { sender: { type: "user", id: chance(.95) ? user : "other" } } : { finishReason: chance(.1) ? "error" : "stop" }) } as any);
    ids.push(message = row.id);
  }
  const origin: any = { source, chat, user, account, generation: member ? "g1" : null, message, thread: member || dm ? null : "7.0",
    external: member ? null : { id: "8.0", workspace: "TEAM", bot: "UBOT" }, ...(member && chance(.8) && { contextIds: ids.filter(() => chance(.8)) }), ...(member && chance(.7) && { profile: chance(.95) ? held : "old" }) };
  await db.insertInto("owner_requests").values({ id: "r1", session_id: session.id, origin: JSON.stringify(origin), requester: "Mira Lee", place: "Chat", ask: pick(["check the proof", "colour \"filters\"?\nplease"]), created: 1, expires: null,
    decision: "accept", answered: 2, handback: JSON.stringify({ message: pick(["print approved", "42 units\nsee https://example.test/x é"]) }), delivery: "compose" } as any).execute();
  if (chance(.04)) await db.updateTable("sessions").set(pick<any>([{ hidden: 1 }, { ended_at: 5, end_reason: "closed" }])).where("id", "=", session.id).execute();
  const dump = async (table: string) => (await db.selectFrom(table as any).selectAll().execute()) as any[];
  const kv = async () => (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:"));
  const before = { kv: await kv(), sessions: await dump("sessions"), messages: await dump("messages"), requests: await dump("owner_requests") };

  const said = pick(["Your poster is ready.", "Your poster is ready.", "  spaced  ", "see /home/x/a.txt", "NO_REPLY", "", "y".repeat(1800), "😀".repeat(901), `it is ${SECRET}`]);
  const change = chance(.2) ? pick(["blocked", "model", "terminal", "permissions", "role"]) : "";
  let asked: string[] | null = null, after = before.kv, own = false;
  (runtime as any).facade.restrictedReply = async (request: any, _config: any, policy: any) => {
    asked = [request.text, policy.instructions, policy.sharedPresetId ?? null];
    own = !policy.teamWorkspace;
    if (change === "blocked") await store.setKv("access:default:slack-blocked", JSON.stringify(["UA"]));
    if (change === "role") await store.setKv("portal:role:ann", "former");
    if (change === "model" || change === "terminal" || change === "permissions") await runtime.config.update((c: any) => {
      if (change === "model") c.model = { provider: "openai", default: "other" }; else if (change === "terminal") c.terminal = { cwd: "/elsewhere" }; else c.slack.default_profile.permissions = "Less.";
    });
    after = await kv();
    await policy.checkAccess();
    return said.trim();
  };
  // Posting is not part of this replay, so the connector never claims the finished reply.
  const connector: any = { verifyRequest: async () => ({ audience }), replyToRequest: async () => "queued" };
  await flushReplies(runtime, () => connector, "r1");
  const [row] = await dump("owner_requests");
  const delivery = row.delivery === "sent" ? "result" : row.delivery;
  const want = own ? [null, "blocked", null] : [asked, delivery, row.response];
  const kind = `${source}: ${own ? "own model" : `${asked ? "asked" : "refused"}, ${delivery}`}`; tally[kind] = (tally[kind] ?? 0) + 1;
  const { team, internal } = audience;
  out.push(JSON.stringify({ kind: "reply", home, ...before, after, said, event: member ? null : { team, internal, workspace: audience.workspace ? { channel, user: "UA", linked: null } : null, draft: null }, want: [JSON.stringify(want)] }));
  await runtime.close();
}
writeFileSync(file, out.join("\n"));
console.log(tally);
