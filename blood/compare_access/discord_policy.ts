/**
 * Replays made-up Discord turns through the TypeScript and Blood turn policies and compares tools, disabled tools,
 * replaced logins, model preset and the exact prompt text.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/. The second argument is an empty directory for made-up homes:
 *   bun compare_access/discord_policy.ts /tmp/dpolicy.jsonl /tmp/dpolicy-homes 2000 && blood run --release nako_compare_access.main -- /tmp/dpolicy.jsonl
 *
 * Every identity and secret is invented.
 */
import "../compare/offline.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "./checkout.ts";
import { wording } from "./wording.ts";
import "./erp_service.ts";
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { ConfigStore } = await load("agent/src/db/config.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { teamDiscordToken } = await load("portal/server/gateway/delegation/people.ts");
const { discord } = await load("portal/server/gateway/modules/discord/index.ts");
const { ModuleHost } = await load("portal/server/gateway/modules/host.ts");
const { turnPolicy } = await load("portal/server/gateway/policy.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

let seed = Number(process.argv[5] ?? 17);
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
const SECRET = "made-up-secret-value", OWNER = "123456789012345678";
const [file, root, count] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? 2000)];
const homes = [null, "All private", `Say ${SECRET} é\n<!-- owner only below -->\nOwner secrets`].map((soul, i) => {
  const home = join(root, `h${i}`); mkdirSync(home, { recursive: true });
  if (soul !== null) writeFileSync(join(home, "SOUL.md"), soul);
  return home;
});
const out: string[] = [], tally: Record<string, number> = {};

for (let n = 0; n < count; n++) {
  const home = pick(homes);
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  if (n < homes.length * 8) runtime.vault().put("MADE_UP", SECRET);
  const { store } = runtime;
  const people = chance(.6) ? [{ discord_id: "202", ...(chance(.6) && { portal_account: "ann" }), ...(chance(.6) ? { permissions: pick(["Only totals.", `"quoted" \n ${SECRET} é`]) } : chance(.6) && { extras: pick(["May merge.", `not "x" \n ${SECRET}`]) }), ...(chance(.5) && { context: "Runs stock </x>" }) }] : [];
  await runtime.config.set({
    ...wording(rnd),
    ...(chance(.4) && { mcp_servers: { "GitHub-x": { url: "http://127.0.0.1:1/a" }, books: { url: "https://erp.example.test/erp-gpt/mcp" } } }), ...(chance(.2) && { model: { provider: "openai", default: "m" } }),
    slack: { coworker_access: chance(.96), default_profile: { team: "TEAM", permissions: "Ordinary work." }, people, ...(chance(.6) && { team_preset: "tp" }), ...(chance(.3) && { chat_preset: "cp" }),
      ...(chance(.4) && { profile_instructions: `Fiscal dates ${SECRET}` }), channel_prompts: { "105": "Not for Discord" } },
    modules: { discord: { enabled: chance(.98), settings: { my_account: OWNER } }, ...(chance(.4) && { desktops: { enabled: chance(.7) } }) },
  } as any);
  const initial = await new ConfigStore(store).get();
  await store.setKv("access:default:discord-users", JSON.stringify(["202", "203", OWNER].filter(() => chance(.96))));
  await store.setKv("access:default:discord-owners", JSON.stringify(chance(.95) ? [OWNER] : []));
  await store.setKv("portal:role:ann", pick(["user", "user", "admin", "former"]));
  for (const s of ["github", "erp", "google"]) if (chance(.4)) await store.setKv(`portal:work:ann:${s}`, uuid());
  const links = chance(.6) ? [{ platform: "discord", user_id: "202", account_id: "ann", token: hex(32) }] : [];
  await store.setKv("portal:chat-bindings", JSON.stringify({ revision: 1, links, former: [], codes: [], failures: [] }));

  const user = pick(["202", "202", "203", OWNER]), owner = user === OWNER, dm = chance(.5), channel = dm ? "101" : "105";
  const found = owner ? null : await new ChatBindings(store).workIdentity("discord", user).catch(() => null);
  const scope = owner ? dm ? "owner" : "owner-channel" : `${teamDiscordToken(initial, user, found?.token)}:${dm ? "dm" : "team"}`;
  const row = await store.createSession({ source: "discord", chatId: `${channel}:${scope}:${user}`, chatType: dm ? "dm" : "channel", userId: user, temporary: chance(.1) });
  const person = chance(.97);
  const said = await store.appendMessage({ sessionId: row.id, role: "user", content: "hi", sender: person ? { type: "user", id: user } : { type: "process", id: "job" } });
  if (chance(.05)) await runtime.config.update((c: any) => { if (chance(.5)) c.model = { provider: "openai", default: "other" }; else c.terminal = { cwd: "/elsewhere" }; });
  const session = (await store.getSession(row.id))!;
  const seen: any = chance(.98) ? { id: chance(.98) ? "1" : "", bot: chance(.98) ? "900" : "", workspace: chance(.95) === dm ? null : pick(["301", "301", "301", ""]), text: pick(["hi", "hi", "hi", "hi", "hi", "hi", "hi", "hi", "hi", "other", ""]) } : undefined;
  const event = chance(.02) ? { team: "TEAM", bot: "900", ts: "1.1", length: 2, internal: true } : undefined;
  const request: any = { session, accountId: "default", requesterId: chance(.98) ? user : "203", sender: owner ? { type: "user", id: user } : undefined, freshHuman: !owner, rootHome: home, text: "hi",
    attachments: [], history: [said], channelType: null, slackEvent: event, platformMessage: seen, signal: new AbortController().signal };
  const modules = new ModuleHost({ runtime, modules: [discord], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null } as any);
  let want: any;
  try {
    const p: any = await turnPolicy(runtime, request, initial, modules, async () => ({}) as any);
    want = [!p.teamWorkspace, p.turnTools.map((t: any) => t.name), [...p.disabledTools ?? []], [...p.work?.sources ?? []].sort(), p.sharedPresetId ?? null, p.instructions, (p.turnContext?.layers ?? []).filter((l: any) => l.text.trim()).map((l: any) => [l.key, l.text])];
  } catch { want = "refused"; }
  const kind = want === "refused" ? "refused" : want[0] ? "owner" : "teammate"; tally[kind] = (tally[kind] ?? 0) + 1;
  out.push(JSON.stringify({ kind: "policy", home, kv: (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:")), initial: JSON.stringify(initial), row: person ? said.id : 0, requester: request.requesterId,
    sessions: [session], event: event ? { team: "TEAM", internal: true, workspace: null, draft: null } : null, seen: seen ?? null, want: [JSON.stringify(want)] }));
  await runtime.close();
}
writeFileSync(file, out.join("\n"));
console.log(tally);
