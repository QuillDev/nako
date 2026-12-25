/**
 * Replays made-up Slack turns through the TypeScript and Blood turn policies and compares everything a turn gets:
 * tools, disabled tools, replaced logins, model preset and the exact prompt text.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/. The second argument is an empty directory for made-up homes:
 *   bun compare_access/policy.ts /tmp/policy.jsonl /tmp/policy-homes 1500 && blood run --release nako_compare_access.main -- /tmp/policy.jsonl
 *
 * Every identity and secret is invented. Draft changes and thread links aren't ported, so no case uses them.
 */
import "../compare/offline.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "./checkout.ts";
import { wording } from "./wording.ts";
import "./erp_service.ts";
const { ConfigStore } = await load("agent/src/db/config.ts");
const { openDatabase } = await load("agent/src/db/database.ts");
const { ChatBindings } = await load("agent/src/db/bindings.ts");
const { profileScope, slackProfile } = await load("portal/server/gateway/delegation/slack-profiles.ts");
const { ModuleHost } = await load("portal/server/gateway/modules/host.ts");
const { slack } = await load("portal/server/gateway/modules/slack/index.ts");
const { turnPolicy } = await load("portal/server/gateway/policy.ts");
const { NakoRuntime } = await load("portal/server/gateway/runtime.ts");

let seed = Number(process.argv[5] ?? 11);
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
const [file, root, count] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? 1500)];
const SOULS = [null, "All private", "Shared voice\n<!-- owner only below -->\nOwner secrets", `Say ${SECRET} é\n<!-- owner only below -->\nx`, "<!-- owner only below -->\nx"];
const homes = SOULS.map((soul, i) => {
  const home = join(root, `h${i}`); mkdirSync(home, { recursive: true });
  if (soul !== null) writeFileSync(join(home, "SOUL.md"), soul);
  return home;
});
const out: unknown[] = [], tally: Record<string, number> = {};

for (let n = 0; n < count; n++) {
  const home = pick(homes);
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  if (n < homes.length * 8) runtime.vault().put("MADE_UP", SECRET);
  const { store } = runtime;
  const servers: any = {};
  for (const [name, server] of Object.entries({
    warehouse: { url: "http://127.0.0.1:1/mcp" }, "GitHub-x": { url: "http://127.0.0.1:1/a" }, copilot: { url: "https://api.githubcopilot.com/mcp" },
    fakehub: { url: "https://notgithub.com/x" }, books: { url: "https://u:p@erp.example.test:8443/erp-gpt/mcp/?q=1#z" }, near: { url: "https://erp.example.test/erp-gpt/mcp/more" }, tool: { command: "npx", args: ["-y", "server-github"] }, "erp two": { url: "https://x.test/y" },
  })) if (chance(.4)) servers[name] = server;
  const people = chance(.6) ? [{ slack_id: "UA", ...(chance(.6) && { portal_account: "ann" }), ...(chance(.6) ? { permissions: pick(["Only totals.", `"quoted" \n ${SECRET} é`]) } : chance(.6) && { extras: pick(["May merge.", `not "x" \n ${SECRET}`]) }), ...(chance(.5) && { context: "Runs stock </x>" }) }] : [];
  const config: any = {
    ...wording(rnd),
    mcp_servers: servers, ...(chance(.3) && { platform_hints: { slack: { append: "HINT" } } }), ...(chance(.2) && { model: { provider: "openai", default: "m" } }),
    slack: { coworker_access: chance(.97), default_profile: { team: "TEAM", permissions: pick(["Ordinary work.", "a\tb"]) }, people,
      ...(chance(.6) && { team_preset: "tp" }), ...(chance(.3) && { chat_preset: "cp" }), ...(chance(.4) && { profile_instructions: `Fiscal dates ${SECRET}` }),
      ...(chance(.5) && { channel_prompts: { C1: "Count units\n<!-- owner only below -->\nPrivate", D1: "", G2: "Plain" } }), ...(chance(.2) && { work_channels: ["C1"] }), ...(chance(.3) && { work_tools: { warehouse: ["read"] } }) },
    // Members' ERP tools need the module on here, as in the TypeScript since acb0f5e7. An older checkout lists them either way.
    modules: { erp: { enabled: true }, slack: { enabled: chance(.98), settings: { my_account: "UOWN" } }, ...(chance(.4) && { desktops: { enabled: chance(.7) } }),
      ...(chance(.4) && { drive_sync: { enabled: false, settings: { erp_server: pick(["erp", "erp two", ""]) } } }) },
  };
  await runtime.config.set(config);
  const initial = await new ConfigStore(store).get();
  await store.setKv("access:default:slack-users", JSON.stringify(["UA", "UB", "UOWN"].filter(() => chance(.96))));
  await store.setKv("access:default:slack-admins", JSON.stringify(chance(.95) ? ["UOWN"] : []));
  if (chance(.04)) await store.setKv("access:default:slack-blocked", JSON.stringify(["UA"]));
  await store.setKv("portal:role:ann", pick(["user", "user", "admin", "former"]));
  for (const s of ["github", "erp", "google"]) if (chance(.4)) await store.setKv(`portal:work:ann:${s}`, uuid());
  const links = chance(.6) ? [{ platform: "slack", user_id: "UA", account_id: "ann", token: hex(32) }] : [];
  await store.setKv("portal:chat-bindings", JSON.stringify({ revision: 1, links, former: chance(.3) ? [{ platform: "slack", user_id: pick(["UA", "UB"]), account_id: "ann" }] : [], codes: [], failures: [] }));

  const user = pick(["UA", "UA", "UB", "UOWN"]), owner = user === "UOWN", dm = chance(.35);
  const channel = dm ? "D1" : pick(["C1", "C1", "G2"]), type = dm ? "dm" : pick(["channel", "thread"]);
  const workspace = { channel, user, verify: async () => true };
  const event: any = owner ? undefined : { team: chance(.96) ? "TEAM" : "TZ", bot: "UBOT", ts: "1.1", length: 2, internal: chance(.97), ...(chance(.97) && { workspace }) };
  let middle = dm ? "owner" : "owner-channel";
  if (!owner) {
    const w = await new ChatBindings(store).workIdentity("slack", user).catch(() => null);
    middle = `${w?.token ?? "guest"}${profileScope(initial, slackProfile(initial, user, true), workspace, user)}:${dm ? "dm" : "team"}`;
  }
  const chat = `${channel}${dm ? "" : ":17.1"}:${middle}:${user}`;
  const row = await store.createSession({ source: "slack", chatId: chat, chatType: type, userId: user, temporary: chance(.1) });
  if (chance(.02)) await runtime.database.db.updateTable("sessions").set({ hidden: 1 }).where("id", "=", row.id).execute();
  if (owner && chance(.2)) await store.setKv(`task_origin:${row.id}`, JSON.stringify({ replyTo: "slack:C9:1.1", requester: "owner", ...(chance(.5) && { rules: "ask first" }) }));
  const person = chance(.97);
  const said = await store.appendMessage({ sessionId: row.id, role: "user", content: "hi", sender: person ? { type: "user", id: user } : { type: "process", id: "job" } });
  // Someone edits the settings between accepting the message and starting the turn. The chat key covers the
  // instructions but not the model, and a terminal folder change must not stop the turn.
  if (chance(.05)) await runtime.config.update(c => { const what = rnd(); if (what < .3) c.slack!.profile_instructions = "changed"; else if (what < .7) c.model = { provider: "openai", default: "other" }; else c.terminal = { cwd: "/elsewhere" }; });
  const session = (await store.getSession(row.id))!;
  const request: any = { session, accountId: "default", requesterId: chance(.98) ? user : "UB", sender: owner ? { type: "user", id: user } : undefined, freshHuman: !owner, rootHome: home, text: "hi",
    attachments: [], history: [said], channelType: dm ? "im" : "channel", slackEvent: event, platformMessage: { id: "1.1", workspace: "TEAM", bot: "UBOT", text: "hi" }, signal: new AbortController().signal };
  const modules = new ModuleHost({ runtime, modules: [slack], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null } as any);
  let want: any;
  try {
    const p: any = await turnPolicy(runtime, request, initial, modules, async () => ({}) as any);
    want = [!p.teamWorkspace, p.turnTools.map((t: any) => t.name), [...p.disabledTools ?? []], [...p.work?.sources ?? []].sort(), p.sharedPresetId ?? null, p.instructions, (p.turnContext?.layers ?? []).filter((l: any) => l.text.trim()).map((l: any) => [l.key, l.text])];
    if (p.guest || p.onlyTools || p.chatOnly || p.turnContext?.ephemeral) throw new Error("unexpected policy kind");
  } catch (error) {
    if ((error as Error).message === "unexpected policy kind") throw error;
    want = "refused";
  }
  const kind = want === "refused" ? "refused" : want[0] ? "owner" : "teammate"; tally[kind] = (tally[kind] ?? 0) + 1;
  const { team, internal } = event ?? {};
  out.push({ kind: "policy", home, kv: (await store.kvWithPrefix("")).filter(r => !r.key.startsWith("migration:")), initial: JSON.stringify(initial), row: person ? said.id : 0, requester: request.requesterId,
    sessions: [{ ...session, temporary: session.temporary }], event: event ? { team, internal: !!internal, workspace: event.workspace ? { channel, user, linked: null } : null, draft: null } : null, want: [JSON.stringify(want)] });
  await runtime.close();
}
writeFileSync(file, out.map(x => JSON.stringify(x)).join("\n"));
console.log(tally);
