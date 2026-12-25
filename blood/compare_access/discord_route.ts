/**
 * Replays made-up Discord messages through the TypeScript and Blood connections and compares who gets a turn, in which chat,
 * with what text, and every row that is logged.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/:
 *   bun compare_access/discord_route.ts /tmp/discord.jsonl 3000 && blood run --release nako_compare_access.main -- /tmp/discord.jsonl
 *
 * Every identity is invented and Discord is faked in memory. Files and access requests aren't ported, so no case attaches a file.
 */
import "../compare/offline.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "./checkout.ts";
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { ConfigStore } = await load("agent/src/db/config.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { teamDiscordToken, workspaceEnabled } = await load("portal/server/gateway/delegation/people.ts");
const { DiscordTransport } = await load("portal/server/gateway/modules/discord/transport.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

let seed = Number(process.argv[4] ?? 7);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
const OWNER = "123456789012345678", BOT = "900";

let socket: any, calls = 0;
(globalThis as any).WebSocket = class extends EventTarget {
  constructor(_url: string) { super(); socket = this; }
  send() {}
  close() {}
};
async function settle() {
  for (let quiet = 0, last = calls; quiet < 40; quiet++) {
    await new Promise(resolve => setImmediate(resolve));
    if (calls !== last) { quiet = 0; last = calls; }
  }
}
const home = mkdtempSync(join(tmpdir(), "nako-discord-"));
const out: string[] = [], tally: Record<string, number> = {};
const say = console.log;
console.log = console.error = () => {};

for (let n = Number(process.argv[3] ?? 3000); n > 0; n--) {
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  const { store } = runtime, bindings = new ChatBindings(store);
  await runtime.config.set({
    slack: { ...(chance(.95) && { coworker_access: true }), ...(chance(.95) && { default_profile: { team: "TEAM", permissions: "Ordinary work." } }), ...(chance(.3) && { profile_instructions: "Fiscal" }),
      ...(chance(.4) && { people: [{ discord_id: "202", portal_account: "ann", permissions: "Totals" }] }) },
    modules: { discord: { enabled: chance(.97), settings: { my_account: chance(.97) ? OWNER : "555555555555555555" } } },
  } as any);
  await store.setKv("access:default:discord-users", JSON.stringify(chance(.1) ? [] : ["202", "203", OWNER].filter(() => chance(.93))));
  await store.setKv("access:default:discord-owners", JSON.stringify(chance(.95) ? [OWNER, "202"] : []));
  await store.setKv("portal:role:ann", pick(["user", "user", "former"]));
  if (chance(.5)) await store.setKv("portal:chat-bindings", JSON.stringify({ revision: 1, links: [{ platform: "discord", user_id: "202", account_id: "ann", token: hex(32) }], codes: [], failures: [] }));
  const kv = (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:"));

  const user = pick([OWNER, OWNER, "202", "202", "202", "203", "204"]), guild = chance(.5), channel = guild ? "105" : pick(["101", "104"]);
  const tag = pick([`<@${BOT}> `, `<@${BOT}> `, `<@!${BOT}> `, ""]);
  const text = pick(["is prod up?", "/status", "  spaced  ", "", "!link", "!linked é", "x !LINKé", "Nako link code: x", "two\nlines é 😀"]);
  const message: any = { id: "7001", channel_id: channel, content: tag + text, author: { id: user, username: pick(["sky", "é"]), avatar: "x" },
    ...(guild ? { guild_id: "301" } : chance(.2) && { guild_id: null }), ...(chance(.8) && { type: pick([0, 0, 0, 19, 19, 7]) }), ...((tag ? chance(.95) : chance(.3)) && { mentions: [{ id: BOT, username: "nako" }] }),
    ...(chance(.3) && { message_reference: { message_id: "6000", channel_id: "1" }, referenced_message: { content: "Nako link code: secret" } }) };
  if (chance(.12)) Object.assign(message, pick<any>([{ webhook_id: "1" }, { application_id: null }, { author: { id: user, username: "b", bot: true } }, { author: { id: user, username: "b", system: true } }, { author: { id: user, username: "" } },
    { channel_id: "x" }, { content: undefined }, { content: null }, { message_reference: null }, { message_reference: { message_id: "q" } }, { mentions: [{}] }, { author: { id: BOT, username: "nako" } }, { type: "0" }, { attachments: null }]));
  const info: any = { id: channel, type: channel === "104" ? 3 : 1, recipients: channel === "104" ? [{ id: user }, { id: "203" }] : [{ id: user }] };
  if (chance(.15)) Object.assign(info, pick<any>([{ id: "9" }, { recipients: [] }, { recipients: [{ id: "209" }] }, { recipients: [{ id: user, bot: true }] }, { recipients: undefined }, { type: 0 }, { type: "1" }, { recipients: [{ id: "z" }] }]));
  const edit = chance(.1), change = chance(.08);
  const wire = JSON.parse(JSON.stringify(message)), table = JSON.parse(JSON.stringify(info));

  let after = kv;
  const turns: unknown[] = [];
  const host: any = {
    config: () => new ConfigStore(store).get(), access: (name: string) => { calls++; return runtime.access.get(name as any); }, bot() {}, votes: {},
    binding: async (id: string) => {
      const c = await new ConfigStore(store).get(), found = await bindings.workIdentity("discord", id);
      return workspaceEnabled(c.slack) && (await runtime.access.get("discord-users")).includes(id) ? teamDiscordToken(c, id, found?.token) : null;
    },
    containsCode: (v: unknown) => bindings.containsCode(v), log: (e: any) => { calls++; return runtime.platformLog.record(e); },
    inbound: async (m: any) => { turns.push([m.chatId, m.text, m.userId, !!m.sender, m.chatType, m.platformMessage.text, m.platformMessage.workspace, m.platformMessage.replyTo ?? null]); },
  };
  const fetch = async () => {
    calls++;
    // Someone changes access while Discord answers.
    if (change) { await store.setKv("access:default:discord-users", JSON.stringify(["203"])); after = (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:")); }
    return Response.json(table);
  };
  const discord = new DiscordTransport(host, { token: "t", myAccount: OWNER, fetch: fetch as any });
  discord.start();
  const frame = (t: string, d: unknown) => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ op: 0, s: 1, t, d }) }));
  frame("READY", { session_id: "s", resume_gateway_url: "ws://x", user: { id: BOT } });
  frame(edit ? "MESSAGE_UPDATE" : "MESSAGE_CREATE", wire);
  await settle();
  discord.stop();
  const rows = (await runtime.database.db.selectFrom("platform_events").select(["kind", "channel", "message_id", "target_id", "user_id", "user_name", "text", "detail", "reason", "raw"]).orderBy("id").execute()).map(r => JSON.stringify(Object.values(r)));
  const kind = turns.length ? user === OWNER ? "owner turn" : "teammate turn" : rows.length ? "logged, no turn" : "nothing"; tally[kind] = (tally[kind] ?? 0) + 1;
  out.push(JSON.stringify({ kind: "discord_route", kv, after, message: wire, info: table, edit, want: [JSON.stringify(turns), ...rows] }));
  await runtime.close();
}
writeFileSync(process.argv[2]!, out.join("\n"));
say(tally);
process.exit(0);
