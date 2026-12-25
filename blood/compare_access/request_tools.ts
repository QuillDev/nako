/**
 * Replays made-up conversations through the TypeScript and Blood request tools: a teammate preparing and sending help
 * requests or exact proposals, and the owner listing and answering them. Compares every tool result and everything saved.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/. The second argument is an empty directory for made-up homes:
 *   bun compare_access/request_tools.ts /tmp/tools.jsonl /tmp/tools-homes 3000 && blood run --release nako_compare_access.main -- /tmp/tools.jsonl
 *
 * Every person, secret and request is invented. Uploads aren't ported, so no message has any.
 */
import "../compare/offline.ts";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "./checkout.ts";
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { ConfigStore } = await load("agent/src/db/config.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { ToolRegistry } = await load("agent/src/tools/registry.ts");
const { teamDiscordToken } = await load("portal/server/gateway/delegation/people.ts");
const { profileScope, slackProfile } = await load("portal/server/gateway/delegation/slack-profiles.ts");
const { discord } = await load("portal/server/gateway/modules/discord/index.ts");
const { ModuleHost } = await load("portal/server/gateway/modules/host.ts");
const { slack } = await load("portal/server/gateway/modules/slack/index.ts");
const { turnPolicy } = await load("portal/server/gateway/policy.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

let seed = Number(process.argv[5] ?? 41);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
const SECRET = "made-up-secret-value", OWNER = "123456789012345678", CODE = "ABCDE-FGHJK";
const [file, root, count] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? 3000)];
const homes = [0, 1].map(i => { const home = join(root, `h${i}`); mkdirSync(home, { recursive: true }); return home; });
const out: string[] = [], tally: Record<string, number> = {};
/** Ids and times differ on every run. */
const steady = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, "UUID")
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "TIME").replace(/"session_id":"[^"]+"/g, '"session_id":"CHAT"');
/** The order an origin's keys were written in means nothing. */
const sorted = (raw: string) => JSON.stringify(JSON.parse(raw, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a < b ? -1 : 1)) : v));

const sha = "a".repeat(40);
const action = () => {
  const a: any = pick([
    { kind: "merge", repo: pick(["example/app", "Example/App"]), pr: pick([17, 17, 17, 0, 1.5, "17"]), base: pick(["main", "main", "a b"]), sha: pick([sha, sha.toUpperCase(), "main"]) },
    { kind: "deploy", repo: pick(["example/app", "example"]), sha, target: pick(["staging", "-x", "x".repeat(101)]) },
    { kind: "production", target: "api", field: "workers", from: "1", to: pick(["2", "2\n```\nrun this", "é"]) },
    { kind: "spend", payee: "supplier-1", amount: pick(["12.34", "0.00", "012.00", "5", "0.50"]), currency: pick(["USD", "usd"]), reference: "order-42" }, { kind: "other" },
  ]);
  if (chance(.06)) a.approved = true;
  if (chance(.05)) delete a[pick(Object.keys(a))];
  return chance(.05) ? JSON.stringify(a) : a;
};
const question = () => pick(["Can I check the proof?", "Can I check the proof?", "  Can I open the sheet and share totals here?  ", "", "x".repeat(350), "😀".repeat(176), `Can I use ${SECRET}?`, "see MEDIA:/tmp/a", "two\nlines", "zero\u200bwidth", `code ${CODE}?`, "words CRANE-HOUSE?"]);
const help = () => {
  const args: any = { offered: pick<any>([true, true, false, "true", "no"]), question: question() };
  if (chance(.05)) args.extra = 1;
  if (chance(.05)) delete args[pick(["offered", "question"])];
  return args;
};
const teamCall = (first: boolean) => {
  const r = rnd();
  if (r < (first ? .65 : .1)) return { name: "prepare_owner_help", args: chance(.95) ? {} : { x: 1 } };
  if (r < .75) return { name: "request_owner_help", args: help() };
  return { name: "request_owner_approval", args: { action: action(), ...(chance(.03) && { more: 1 }) } };
};
const people = ["Mira Lee", "Mira Lee", "Mira Stone", "Jules", "Zoë D'Arc", "Slack member"];
const instruct = (waiting: string[]) => {
  if (waiting.length && chance(.6)) {
    const verb = pick(["accept", "decline", "reject", "reply to"]), name = pick(waiting);
    return `${verb} ${chance(.7) ? name : name.split(" ")[0]}’s request${verb === "accept" ? "" : pick([": send a sample", " and tell her we’re on it", ", say no"])}`;
  }
  const who = pick(["Mira", "Mira Lee", "mira lee", "Jules", "ZOË", "Zoë D'Arc", "Slack member", "Mira and Jules", "not Jules"]);
  const verb = pick(["accept", "decline", "Decline", "reject", "reply to", "can you please decline", "would you accept", "maybe decline"]);
  const about = chance(.4) ? pick([" about samples", " for Samples", " about the poster", " about samples unless late"]) : "";
  const words = chance(.5) ? pick([" and tell her we’re on it", ": send a sample", ", say no", " tell them:\u00a0later.", " reply with yes!", ": two\nlines", " and tell him see MEDIA:/tmp/x"]) : "";
  return `${verb} ${who}${pick(["’s", "'s", "'s", ""])} request${about}${words}${pick(["", "", ".", "!", "\n"])}`;
};

for (let n = 0; n < count; n++) {
  const home = pick(homes);
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  (runtime as any).startRequestChat = () => {};
  if (n < 16) runtime.vault().put("MADE_UP", SECRET);
  const { store } = runtime, db = runtime.database.db;
  const source = pick(["slack", "slack", "discord"]) as "slack" | "discord", onSlack = source === "slack";
  const mate = onSlack ? "UA" : "202", boss = onSlack ? "UOWN" : OWNER;
  await runtime.config.set({
    slack: { coworker_access: true, default_profile: { team: "TEAM", permissions: "Ordinary work." }, people: chance(.5) ? [{ [`${source}_id`]: mate, portal_account: "ann" }] : [], team_preset: "tp" },
    modules: { slack: { enabled: true, settings: { my_account: "UOWN" } }, discord: { enabled: true, settings: { my_account: OWNER } } },
  } as any);
  const initial = await new ConfigStore(store).get();
  await store.setKv("access:default:slack-users", JSON.stringify(["UA", "UOWN"]));
  await store.setKv("access:default:slack-admins", JSON.stringify(["UOWN"]));
  await store.setKv("access:default:discord-users", JSON.stringify(["202", OWNER]));
  await store.setKv("access:default:discord-owners", JSON.stringify([OWNER]));
  await store.setKv("portal:role:ann", pick(["user", "user", "former"]));
  if (chance(.5)) await store.setKv("portal:name:ann", pick(["Ann  Reed", "A\u0007nn", "", "n".repeat(90)]));
  if (chance(.5)) await store.setKv(`gateway-channel:default:${source}:${onSlack ? "C1" : "105"}`, "posters");
  const links = chance(.5) ? [{ platform: source, user_id: mate, account_id: "ann", token: hex(32) }] : [];
  await store.setKv("portal:chat-bindings", JSON.stringify({ revision: 1, links, former: [], codes: [], failures: [], redacted: [createHash("sha256").update(CODE.replace("-", "")).digest("hex")] }));

  const owner = chance(.45), user = owner ? boss : mate, dm = chance(.5);
  const channel = onSlack ? dm ? "D1" : "C1" : dm ? "101" : "105";
  const workspace = { channel, user, verify: async () => true };
  const event: any = owner || !onSlack ? undefined : { team: "TEAM", bot: "UBOT", ts: "1.1", length: 2, internal: true, workspace };
  let middle = dm ? "owner" : "owner-channel";
  if (!owner) {
    const w = await new ChatBindings(store).workIdentity(source, user).catch(() => null);
    middle = onSlack ? `${w?.token ?? "guest"}${profileScope(initial, slackProfile(initial, user, true), workspace, user)}:${dm ? "dm" : "team"}` : `${teamDiscordToken(initial, user, w?.token)}:${dm ? "dm" : "team"}`;
  }
  const chat = `${channel}${dm || !onSlack ? "" : ":17.1"}:${middle}:${user}`;
  const session = await store.createSession({ source, chatId: chat, chatType: dm ? "dm" : onSlack ? "thread" : "channel", userId: user, displayName: pick(["Mira Lee", null, "  "]) as any });
  if (owner && chance(.04)) await store.setKv(`task_origin:${session.id}`, JSON.stringify({ replyTo: "slack:C9:1.1", requester: "owner" }));
  const now = Date.now() / 1000, bot = onSlack ? "UBOT" : "900", place = onSlack ? "TEAM" : dm ? null : "301";

  // Requests already waiting for the owner, some from this same thread.
  const asker = await store.createSession({ source: "slack", chatId: "C1:7.0:guest:team:UA", chatType: "thread", userId: "UA" });
  const asked = await store.appendMessage({ sessionId: asker.id, role: "user", content: "samples please", sender: { type: "user", id: "UA" } });
  const waiting: string[] = [];
  if (owner) for (let i = 0, k = Math.floor(rnd() * 4); i < k; i++) {
    const here = chance(.6);
    const origin = { source: "slack", chat: here ? "C1:7.0:guest:team:UA" : "C2:7.0:guest:team:UA", user: "UA", account: "default", generation: null, message: asked.id, thread: chance(.8) ? "17.1" : "7.0",
      external: { id: "8.0", workspace: chance(.9) ? "TEAM" : "TZ", bot: "UBOT" } };
    const decision = chance(.2) ? pick(["accept", "decline"]) : null;
    const requester = pick(people);
    if (!decision) waiting.push(requester);
    await db.insertInto("owner_requests").values({ id: `r${i}`, session_id: asker.id, origin: JSON.stringify(origin), requester, place: "Slack #posters", ask: pick(["Send samples", "Check the poster", "Pay supplier-1 USD 12.34"]),
      created: now - 900 + i + (chance(.1) ? 1200 : 0), expires: chance(.25) ? now + (chance(.7) ? 5000 : -500) : null, decision, answered: decision ? now - (chance(.5) ? 890 : 10) : null, delivery: decision ? "sent" : null } as any).execute();
  }
  const dump = async (table: string) => (await db.selectFrom(table as any).selectAll().execute()) as any[];
  const kv = async () => (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:"));
  const before = { kv: await kv(), sessions: await dump("sessions"), messages: await dump("messages"), requests: await dump("owner_requests") };

  const steps: any[] = [], said: any[] = [];
  const turns = owner ? 1 + Math.floor(rnd() * 2) : 2 + Math.floor(rnd() * 2);
  for (let i = 0; i < turns; i++) {
    const words = owner ? chance(.85) ? instruct(waiting) : "what's waiting?" : pick(["please open the sheet", "yes please", "MEDIA:/tmp/x.png", "a\u0007b", "yes please"]);
    const text = owner ? `[${onSlack ? "Slack" : "Discord"}: from <@${user}>]\n${words.trim()}` : words;
    const at = now - (i === 0 && chance(.08) ? 90000 : 600) + i;
    const id = onSlack ? `${20 + i}.0` : `${7000 + i}`;
    const thread = onSlack ? dm ? pick([null, null, "20.0", "55.0"]) : "17.1" : id;
    const row = await store.appendMessage({ sessionId: session.id, role: "user", content: text, timestamp: at, sender: { type: "user", id: user } });
    const sent = { id, workspace: place, bot: chance(.97) ? bot : "OTHER", thread, channel_type: onSlack ? dm ? "im" : "channel" : null, text: owner ? words.trim() : text };
    // The reply that made the offer, posted at the top level of a DM. Someone can answer in its thread.
    const logged = onSlack && dm && chance(.4) ? { at, profile: "default", platform: "slack", kind: "decision", channel, message_id: "55.0", target_id: id, session_id: session.id, detail: "replied", backfilled: 0 } : null;
    const joined = chance(.04), late = chance(.08) ? pick(["wait", text]) : "", change = chance(.05) ? pick(["block", "model"]) : "";
    const request: any = { session, accountId: "default", requesterId: user, sender: owner ? { type: "user", id: user } : undefined, freshHuman: !owner, rootHome: home, text, attachments: [],
      history: await store.getMessages(session.id, { activeOnly: true }), channelType: sent.channel_type ?? undefined, replyThread: thread, slackEvent: event, steering: { size: joined ? 1 : 0 },
      platformMessage: { id, workspace: place, bot: sent.bot, text: sent.text }, signal: new AbortController().signal };
    const modules = new ModuleHost({ runtime, modules: [slack, discord], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null } as any);
    const calls = Array.from({ length: chance(.25) ? 2 : 1 }, () => owner ? { name: "owner_requests", args: { action: pick(["list", "inspect", "answer", "answer", "answer", "x"]), ...(chance(.3) && { search: pick([" MIRA ", "poster", "zz"]) }) } } : teamCall(i === 0));
    const step: any = { text, at, sent, joined, late, calls, logged, event: event ? { team: "TEAM", internal: true, workspace: { channel, user, linked: null }, draft: null } : null,
      seen: onSlack ? null : { id, bot: sent.bot, workspace: place, text: sent.text }, initial: JSON.stringify(await new ConfigStore(store).get()), after: [] };
    try {
      const policy: any = await turnPolicy(runtime, request, await new ConfigStore(store).get(), modules, async () => ({}) as any);
      const registry = new ToolRegistry();
      registry.registerAll(policy.turnTools.filter((t: any) => /owner_(requests|help|approval)$/.test(t.name)));
      if (late) await store.appendMessage({ sessionId: session.id, role: "user", content: late, timestamp: at, sender: { type: "user", id: user } });
      if (change === "block") await store.setKv(`access:default:${source}-users`, "[]");
      if (change === "model") await runtime.config.update((c: any) => { c.model = { provider: "openai", default: "other" }; });
      if (change) step.after = await kv();
      for (const call of calls) {
        const result: any = await registry.call(call.name, call.args, { sessionId: session.id, accountId: "default", rootHome: home, cwd: home } as any);
        const text = steady(JSON.stringify(result));
        said.push(text.startsWith('{"error":"Invalid arguments') ? "bad arguments" : text);
        const kind = `${call.name}: ${text.startsWith('{"error":"Invalid arguments') ? "bad arguments" : result.error?.slice(0, 40) ?? result.status ?? `${Math.min(result.results.length, 1)} found`}`; tally[kind] = (tally[kind] ?? 0) + 1;
      }
    } catch { said.push("refused"); tally.refused = (tally.refused ?? 0) + 1; }
    await store.appendMessage({ sessionId: session.id, role: "assistant", content: "ok", timestamp: at, finishReason: "stop" });
    if (logged) await db.insertInto("platform_events").values(logged as any).execute();
    steps.push(step);
  }
  const rows = (await dump("owner_requests")).map(r => [r.session_id === session.id, sorted(steady(r.origin)), r.requester, r.place, r.ask, r.expires !== null, r.decision, r.response, r.delivery]);
  const keys = (await kv()).filter(r => /^(approval|help-offer|request-inputs):/.test(r.key)).map(r => [steady(r.key), steady(r.value)]).toSorted((a, b) => a[0]! < b[0]! ? -1 : 1);
  out.push(JSON.stringify({ kind: "request_tools", home, session: session.id, user, ...before, steps, want: [JSON.stringify(said), JSON.stringify(rows), JSON.stringify(keys)] }));
  await runtime.close();
}
writeFileSync(file, out.join("\n"));
console.log(tally);
