/**
 * Replays made-up chats through the TypeScript and Blood access checks and compares the answers:
 * who may use a chat, whether a thread's origin is trusted, and whether a chat is a member's.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/ (cases are the same every run):
 *   bun compare_access/cases.ts /tmp/access.jsonl 6000 && blood run --release nako_compare_access.main -- /tmp/access.jsonl
 *
 * Every identity is invented. No real database is read.
 */
import "../compare/offline.ts";
import { writeFileSync } from "node:fs";
import { load } from "./checkout.ts";
import "./erp_service.ts";
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { ConfigStore } = await load("agent/src/db/config.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { SessionStore } = await load("agent/src/db/sessions.ts");
const { workAccounts } = await load("agent/src/db/work.ts");
const { audience } = await load("portal/server/gateway/delegation/policy.ts");
const { teamDiscordToken } = await load("portal/server/gateway/delegation/people.ts");
const { portalScope, profileScope, slackProfile } = await load("portal/server/gateway/delegation/slack-profiles.ts");
const { memberChat } = await load("portal/server/gateway/policy.ts");
const { assertTrustedOrigin, privateSlackReply, readTaskOrigin } = await load("portal/server/gateway/task-origin.ts");

// mulberry32
let seed = 7;
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const some = <T>(xs: T[], p: number) => xs.filter(() => chance(p));
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
const S = ["UA", "UB", "WC9", "UOWN"], D = ["11", "22", "999"], A = ["ann", "bob"];
const out: unknown[] = [];
const tally: Record<string, Record<string, number>> = {};
const count = (kind: string, answer: string) => { (tally[kind] ??= {})[answer] = (tally[kind][answer] ?? 0) + 1; };

/** Every stored setting except the migration's own timestamp, which changes each run. */
const settings = async (store: any) => (await store.kvWithPrefix("")).filter((row: any) => !row.key.startsWith("migration:"));

async function audienceCase() {
  const db = await openDatabase(":memory:"); const store = new SessionStore(db);
  const people: any[] = [];
  const ps = some(["UA", "UB", "WC9"], .4), ds = some(["11", "22"], .4), as = some(A, .5);
  while (ps.length || ds.length || as.length) {
    const p: any = {};
    if (chance(.3)) p.prompt_version = 1 + Math.floor(rnd() * 3);
    if (ps.length && chance(.7)) p.slack_id = ps.pop(); if (ds.length && chance(.6)) p.discord_id = ds.pop(); if (as.length && chance(.6)) p.portal_account = as.pop();
    if (!p.slack_id && !p.discord_id && !p.portal_account) continue;
    if (chance(.5)) p.permissions = pick(["read", " wríte “x” 😀 "]); if (chance(p.permissions ? .02 : .5)) p.extras = pick(["may merge", " mäy “x”\n😀 "]); if (chance(.3)) p.context = pick(["", "ctx\n\u0007"]); if (chance(.2)) p.name = "Nm";
    people.push(p);
  }
  const team = pick(["TEAM", "TEAM", "TEAM", "TOTHER"]);
  const target = { team: pick(["TEAM", "TEAM", "TZ"]), ...(chance(.5) && { requesters: ["UA"] }), ...(chance(.7) && { draft_only: some(["UA", "UB"], .7) }),
    preset: "p", repo: "a/b", id: 4, base: "main", roots: ["src/"], app_id: 1, installation: 2, key: "k", allow_same_repo: true } as any;
  if (target.draft_only && !target.draft_only.length) delete target.draft_only;
  const slack: any = { zzz: { "2": 1, "1": 1.5, b: null }, ...(chance(.95) && { coworker_access: chance(.95) }), ...(chance(.95) && { default_profile: { permissions: " base ", team: "TEAM" } }),
    ...(chance(.7) && { people }), ...(chance(.3) && { work_channels: some(["C1", "G2"], .6) }), ...(chance(.6) && { team_preset: "tp" }), ...(chance(.3) && { profile_instructions: "ins" }),
    ...(chance(.3) && { instructions_version: 2 }), ...(chance(.3) && { default_permissions_version: 3 }), ...(chance(.2) && { team_invoice_submissions: chance(.5) }),
    ...(chance(.3) && { work_tools: { acme: ["read"], "7": [] } }), ...(chance(.3) && { channel_prompts: { C1: "hey", D1: "" } }),
    ...(chance(.6) && { draft_channels: { C1: target } }), ...(chance(.3) && { thread_links: [{ source: "C9", team: "TEAM", user: "UA", channel: "C1" }] }), ...(chance(.1) && { team_repos: ["x"] }) };
  const config: any = { mcp_servers: { acme: { url: "http://x", enabled: true, args: ["é"], timeout: 1.0 } }, ...(chance(.97) && { slack }),
    modules: { slack: { settings: { my_account: "UOWN" }, enabled: chance(.95) }, discord: { enabled: chance(.95), settings: { my_account: "999" } },
      ...(chance(.3) && { erp: { settings: { a: [1, { b: "c" }] }, junk: 1, enabled: true } }), ...(chance(.3) && { drive_sync: { settings: { erp_server: pick(["acme", "", 5]) } } }) } };
  const draftCase = chance(.2);
  if (draftCase && config.slack) {
    config.slack.team_preset ??= "tp"; config.modules.slack.enabled = true;
    config.slack.draft_channels = { C1: { ...target, team: "TEAM", draft_only: chance(.75) ? ["UB"] : ["UA"] } };
    if (chance(.85)) config.slack.people = (config.slack.people ?? []).filter((p: any) => p.slack_id !== "UB");
  }
  const kv = async (k: string, v: string) => store.setKv(k, v);
  await kv("config:default", JSON.stringify(config));
  const access = { "slack-users": some(S, .85), "slack-blocked": some(["UA", "UB", "UOWN"], .06), "slack-admins": some(["UOWN", "UA"], .8), "discord-users": some(D, .85), "discord-owners": some(["999", "11"], .8) };
  if (draftCase && chance(.9)) access["slack-users"] = access["slack-users"].filter(u => u !== "UB");
  for (const [k, v] of Object.entries(access)) if (chance(.97)) await kv(`access:default:${k}`, JSON.stringify(v));
  for (const a of A) if (chance(.85)) await kv(`portal:role:${a}`, pick(["user", "admin", "user", "former"]));
  for (const a of A) for (const s of ["github", "erp", "google"]) if (chance(.25)) await kv(`portal:work:${a}:${s}`, chance(.97) ? uuid() : "bad");
  const tok = () => uuid().replaceAll("-", "");
  const links: any[] = [], former: any[] = [];
  for (const [i, u] of (["UA", "UB"] as const).entries()) if (chance(.4)) links.push({ platform: "slack", user_id: u, account_id: chance(.8) ? A[i] : A[1 - i], token: tok() });
  for (const [i, u] of (["11", "22"] as const).entries()) if (chance(.4)) links.push({ platform: "discord", user_id: u, account_id: chance(.8) ? A[i] : A[1 - i], token: tok() });
  if (chance(.4)) former.push({ platform: "slack", user_id: pick(["UA", "UB"]), account_id: pick(A) });
  if (chance(.7)) await kv("portal:chat-bindings", JSON.stringify({ revision: 1, links, ...(chance(.8) && { former }), codes: [], failures: chance(.98) ? [] : "x" }));
  const source = draftCase ? "slack" : pick(["slack", "slack", "slack", "discord", "portal"]);
  const own = !draftCase && chance(.2);
  const sender = draftCase ? "UB" : source === "discord" ? (own ? "999" : pick(["11", "22"])) : own ? "UOWN" : chance(.97) ? pick(["UA", "UB", "WC9"]) : "bad";
  const type = draftCase && chance(.95) ? "channel" : pick(["dm", "channel", "thread", "channel", ...(chance(.1) ? ["other"] : [])]);
  const channel = draftCase && type === "channel" ? "C1" : source === "discord" ? "3" : type === "dm" ? (chance(.95) ? "D1" : "C1") : chance(.95) ? pick(["C1", "G2", "C1", "C9"]) : "D1";
  const c = await new ConfigStore(store).get().catch(() => null);
  const linkedTurn = chance(.1) ? uuid() : undefined;
  const workspace = chance(.95) ? { channel: chance(.9) ? channel : "C1", user: chance(.8) ? sender : "UOTHER", ...(linkedTurn && { linkedTurn }), verify: async () => true } : undefined;
  const draftText = c?.slack?.draft_channels?.C1 && chance(.9) ? JSON.stringify(c.slack.draft_channels.C1) : "{}";
  const event: any = source === "slack" && chance(.95) ? { team: draftCase && chance(.95) ? "TEAM" : team, bot: "UBOT", ts: "1.1", length: 1, internal: chance(.96), workspace, ...(chance(draftCase ? .97 : .5) && { draft: { channel: chance(.9) ? "C1" : "G2", target: draftText, verify: async () => true } }) } : source === "discord" && chance(.05) ? { team, internal: true } : undefined;
  let middle = pick(["owner", "owner-channel", "draft:team", `guest:${type === "dm" ? "dm" : "team"}`]);
  if (!own && c && chance(.75)) try {
    const w = await new ChatBindings(store).workIdentity(source as any, sender); const sc = type === "dm" ? "dm" : "team";
    middle = source === "discord" ? `${teamDiscordToken(c, sender, w.token)}:${sc}` : `${w.token ?? "guest"}${profileScope(c, slackProfile(c, sender, true), chance(.95) ? workspace : { channel: "C9" }, sender)}:${sc}`;
  } catch {}
  if (draftCase && chance(.95)) middle = "draft:team";
  if (own && chance(.8)) middle = type === "dm" ? "owner" : "owner-channel";
  const chat = `${channel}${source === "slack" && chance(.6) ? pick([":1700.0001", ":17", ":1.", ":1700.0001"]) : ""}:${middle}:${chance(.98) ? sender : "UB"}`;
  let want: any;
  try { const r: any = await audience(store, config && await new ConfigStore(store).get(), source, chat, type, sender, event);
    want = r === null ? "nobody" : r === "owner" ? "owner" : [r.scope, r.accountId, r.accounts ? [r.accounts.github, r.accounts.services.erp ?? null, r.accounts.google] : null, !!r.draftOnly, !!r.teamWorkspace, r.profile ?? null];
  } catch { want = "refused"; }
  let scope: any; try { scope = portalScope(await new ConfigStore(store).get(), "ann", true, await workAccounts(store, "ann")).scope; } catch { scope = "refused"; }
  count("audience", typeof want === "string" ? want : want[3] ? "draft" : "team");
  const rows = await settings(store);
  out.push({ kind: "audience", kv: rows, source, chat, type, sender, event: event ? { team: event.team, internal: !!event.internal, workspace: event.workspace ? { channel: event.workspace.channel, user: event.workspace.user, linked: linkedTurn ?? null } : null, draft: event.draft ? { channel: event.draft.channel, target: event.draft.target } : null } : null, want: JSON.stringify(want), scope });
  await db.close();
}

// Schema and JSON parse errors are worded differently, so they only count as refused.
const REASONS = ["Not an owner account", "Unknown thread", "Not an owner thread", "Not an owner chat", "Unverified thread origin",
  "Unverified requester", "Member chat unavailable"];
async function answer(check: () => Promise<unknown>) {
  try { return String(await check()); }
  catch (error) { return REASONS.includes((error as Error).message) ? (error as Error).message : "refused"; }
}

const RECORDS = [
  { replyTo: "slack:C1:17.1", requester: "owner" }, { replyTo: "slack:C1:17.1", rules: "ask first", requester: "owner" },
  { replyTo: "slack:C1:17.1" }, { replyTo: "slack:D1", rules: "ask" }, { replyTo: "slack:X1" }, { replyTo: "slack:C1:17." }, { replyTo: "" , requester: "owner" },
  { replyTo: "slack:C1", requester: "member" }, { replyTo: "slack:C1", rules: 4, requester: "owner" }, { replyTo: "slack:C1", rules: 4 },
  { replyTo: "slack:C1", rules: null }, { replyTo: "slack:C1", extra: 1 }, { replyTo: "slack:C1", extra: 1, requester: "owner" }, { requester: "owner" }, [], 5, null,
];

async function originCase() {
  const db = await openDatabase(":memory:");
  const store = new SessionStore(db);
  const odd = pick([0, .03, .12]);
  await store.setKv("config:default", JSON.stringify({ modules: { slack: { enabled: !chance(odd), settings: { my_account: "UOWN" } }, discord: { enabled: true, settings: { my_account: "999" } } } }));
  for (const [list, id] of [["slack-users", "UOWN"], ["slack-admins", "UOWN"], ["discord-users", "999"], ["discord-owners", "999"]]) {
    if (!chance(odd)) await store.setKv(`access:default:${list}`, JSON.stringify([id]));
  }
  if (chance(odd / 3)) await store.setKv("portal:role:default", pick(["user", "revoked"]));
  const ids = ["s0", "s1", "s2", "s3"].slice(0, 1 + Math.floor(rnd() * 4));
  const sessions: any[] = [], messages: any[] = [];
  for (const [i, id] of ids.entries()) {
    const source = pick(["portal", "portal", "portal", "cli", "cron", "slack", "discord", ...(chance(odd) ? ["other"] : [])]);
    const chat = { slack: "D1:owner:UOWN", discord: "3:owner:999" }[source] ?? `chat${i}`;
    const platform = source === "slack" || source === "discord";
    const own = platform ? (source === "slack" ? "UOWN" : "999") : pick(["owner", null]);
    const next = ids[i + 1] ?? (chance(.1) ? pick([...ids, "gone"]) : null);
    const relay = next !== null && chance(.4);
    const user = chance(odd) ? pick(["member", "UA", "", null]) : own;
    sessions.push({ id, source, user_id: user, chat_id: chance(odd) ? "D1:owner:UA" : chat, chat_type: platform && chance(odd) ? "channel" : "dm",
      parent_session_id: relay ? null : chance(.1) ? "" : next, ended_at: chance(.1) ? 5 : null, hidden: chance(.05) ? 1 : 0, account_id: chance(odd) ? pick(["ann", ""]) : "default" });
    const say = (sender_type: string | null, sender_id: string | null, content: string | null = "hi", role = "user") => messages.push({ session_id: id, role, sender_type, sender_id, content });
    if (relay) say("thread", chance(odd) ? pick([null, ""]) : next);
    if (chance(.6)) say("user", user ?? "owner");
    if (chance(.3)) say(pick([null, "process", "cron", "agent"]), pick([null, "job"]));
    if (chance(.2)) say("user", null);
    if (chance(.2)) say("user", "UA", "hi", "assistant");
    if (chance(odd)) say("user", pick(["UA", "member"]));
    if (chance(odd)) say("process", "review-followups");
    if (chance(.15)) say(pick(["process", "thread", null]), "module", pick([`x\n\n(review:${hex(24)})`, `x\n(review:${hex(24)})`, `é\n\n(review:${"G".repeat(24)})`, `x\n\n(review:${hex(24)})\n`]));
    if (chance(.25)) await store.setKv(`task_origin:${id}`, chance(odd) ? "{" : JSON.stringify(chance(odd * 4) ? pick(RECORDS) : RECORDS[Math.floor(rnd() * 2)]));
  }
  for (const s of sessions) await db.db.insertInto("sessions").values({ ...s, started_at: 1, profile_name: "default" }).execute();
  for (const m of messages) await db.db.insertInto("messages").values({ ...m, timestamp: 1 }).execute();
  // Old Slack work the owner may still discuss privately, which random records rarely produce.
  const old = sessions[0].source === "portal" && chance(.6);
  if (old) await store.setKv("task_origin:s0", chance(.1) ? "{" : JSON.stringify(pick(RECORDS)));
  const requester = old && chance(.8) ? "owner" : pick(["owner", "owner", "owner", "member", null]);
  const sender = old && chance(.8) ? { type: "user", id: "owner" } : pick<any>([{ type: "user", id: "owner" }, { type: "user", id: "owner" }, { type: "thread", id: "owner" }, { type: "user", id: "UA" }, { type: "user", id: null }, null]);
  const row = (await store.getSession("s0"))!;
  const work = await answer(async () => { await assertTrustedOrigin(store, "s0"); return "trusted"; });
  const review = await answer(async () => { await assertTrustedOrigin(store, "s0", "review-notice"); return "trusted"; });
  const record = await answer(async () => { const o = await readTaskOrigin(store, "s0"); return o && JSON.stringify([o.replyTo, o.rules ?? null]); });
  const reply = await answer(() => privateSlackReply(store, row, requester, sender ?? undefined));
  count("origin", work); count("review", review); count("private reply", reply);
  out.push({ kind: "origin", kv: await settings(store), sessions, messages, requester, sender, want: [work, review, record, reply] });
  await db.close();
}

async function memberCase() {
  const db = await openDatabase(":memory:");
  const store = new SessionStore(db);
  for (const id of ["ann", "bob", "default", "a b", ""]) if (chance(id === "ann" ? .9 : .3)) await store.setKv(`portal:role:${id}`, pick(["user", "user", "admin", "revoked", ""]));
  const account = pick(["ann", "ann", "ann", "bob", "default", "default", "a b", "", "é"]);
  const source = pick(["portal", "portal", "portal", "portal", "slack", "discord", "cli", "cron", "other"]);
  const user = account === "default" ? pick(["owner", null, "member", "UA", ""]) : pick(["member", "member", "member", "owner", null]);
  const chat = pick(["x", "x", "x", "inbox", "", null]);
  const want = await answer(() => memberChat({ store } as never, account, source, user, chat));
  count("member", want);
  out.push({ kind: "member", kv: await settings(store), account, source, user, chat, want: [want] });
  await db.close();
}

for (let n = Number(process.argv[3] ?? 6000); n > 0; n--) { await audienceCase(); await originCase(); await memberCase(); }
writeFileSync(process.argv[2]!, out.map(x => JSON.stringify(x)).join("\n"));
console.log(tally);
