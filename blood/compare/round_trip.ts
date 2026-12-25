/**
 * Goes from the TypeScript to Blood and back on one made-up home: each server in turn answers a teammate and the owner in a shared Slack thread, and
 * the next one must go on from exactly what the last one saved. Only one server runs at a time.
 *
 * Run from blood/: bun compare/round_trip.ts <server binary> <TypeScript checkout>
 * The checkout needs `bun install` in its agent/ and portal/server/. Every person, token and message is made up, and no network is reachable.
 */
import "./offline.ts";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { slackFault } from "./strict.ts";

if (process.argv.length < 4) { console.log("bun compare/round_trip.ts <server binary> <TypeScript checkout>"); process.exit(2); }
const from = (path: string) => import(join(resolve(process.argv[3]!), path));
const { openDatabase } = await from("agent/src/db/database.ts"), { createAgentFacade } = await from("portal/server/gateway/facade.ts"), { createSlack } = await from("portal/server/gateway/modules/slack/index.ts");
const { ModuleHost } = await from("portal/server/gateway/modules/host.ts"), { NakoRuntime } = await from("portal/server/gateway/runtime.ts"), { ConfigStore } = await from("agent/src/db/config.ts");

const top = mkdtempSync(join(tmpdir(), "nako-round-")), home = join(top, "home"); mkdirSync(home);
type Call = { by: string; system: string; input: any[]; tools: string[] };
const calls: Call[] = [], posts: string[] = [], faults: unknown[] = [];
let sockets: any[] = [], server = "", bad = 0, count = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1800)); };
const until = async (what: string, f: () => any, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await f()) return; throw new Error(`waited for ${what}`); };
const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req, local) {
  const path = new URL(req.url).pathname;
  if (path === "/slack-socket") return local.upgrade(req, { data: {} }) ? undefined : new Response(null, { status: 400 });
  const raw = await req.text(); let body: any; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
  if (path.startsWith("/slack/")) {
    const method = path.slice(7), user = body.user ?? body.users, fault = slackFault(method, (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded"), body);
    if (fault) { faults.push([server, method, fault, raw]); return Response.json({ ok: false, error: fault }); }
    if (method === "chat.postMessage") posts.push(body.text);
    return Response.json({ ok: true, ...({
      "auth.test": { team_id: "TEAM", user_id: "UBOT", bot_id: "BSELF" }, "apps.connections.open": { url: `ws://127.0.0.1:${fake.port}/slack-socket` },
      "users.info": { user: { id: user, name: "x", real_name: user === "UMATE" ? "Mira Lee" : "Alex", team_id: "TEAM", is_bot: false, deleted: false, is_restricted: false, is_ultra_restricted: false } },
      "conversations.info": { channel: { id: body.channel, is_member: true, is_shared: false, is_ext_shared: false, is_im: false, is_mpim: false, is_private: true, is_channel: true } },
      "conversations.members": { members: ["UOWNER", "UMATE"] }, "conversations.open": { channel: { id: "D7" } }, "conversations.history": { messages: [] }, "conversations.replies": { messages: [] }, "chat.postMessage": { ts: `900.${posts.length}` },
    } as any)[method] });
  }
  calls.push({ by: server, system: body.instructions ?? "", input: body.input, tools: (body.tools ?? []).map((t: any) => t.name) });
  const ev = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  return new Response(ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: `answer ${calls.length}` }) + ev("response.completed", { response: { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } }), { headers: { "content-type": "text/event-stream" } });
}, websocket: { open(ws: any) { sockets.push(ws); ws.send(JSON.stringify({ type: "hello" })); }, message() {}, close(ws: any) { sockets = sockets.filter(s => s !== ws); } } });
const base = `http://127.0.0.1:${fake.port}`, file = join(home, "nako.db");
writeFileSync(join(home, ".env"), "OPENAI_API_KEY=fake\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\n");
writeFileSync(join(home, "SOUL.md"), "TEAM-VOICE\n<!-- owner only below -->\nPRIVATE-VOICE"); writeFileSync(join(home, "OWNER.md"), "OWNER-FILE");
mkdirSync(join(home, "skills/tools/made-up"), { recursive: true }); writeFileSync(join(home, "skills/tools/made-up/SKILL.md"), "---\nname: made-up\ndescription: MADE-UP-SKILL\n---\nBody\n");
const presets = [{ id: "tp", name: "Team", pick: { provider: "openai", model: "m", effort: "low", speed: "" } }];
const config = { prompts: { agent: { lookup: "OWN-LOOKUP" }, safety: { coworker_requests: "OWN-RULES" }, slack: { intro: "OWN-SLACK" }, owner: { intro: "OWN-OWNER {text}" }, shared_thread: { rules: "OWN-SHARED" }, person: { extras: "OWN-EXTRAS {sender} {extras}" } }, model: { provider: "openai", default: "m" }, platform_hints: { slack: { append: "TEAM-NOTES\n<!-- owner only below -->\nPRIVATE-NOTES" } },
  slack: { coworker_access: true, team_preset: "tp", shared_threads: ["CROOM"], channel_prompts: { CROOM: "ROOM-RULES\n<!-- owner only below -->\nPRIVATE-RULES" },
    default_profile: { team: "TEAM", permissions: "TEAM-DEFAULTS" }, people: [{ slack_id: "UMATE", extras: "MIRA-EXTRAS", context: "Runs stock" }] },
  modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } } } };

const say = async (user: string, text: string, thread = "300.1") => {
  const n = posts.length, ts = `${400 + ++count}.1`;
  sockets.at(-1).send(JSON.stringify({ type: "events_api", envelope_id: `e${count}`, payload: { team_id: "TEAM", event: { type: "message", channel_type: "channel", channel: "CROOM", thread_ts: thread, ts, user, text: `<@UBOT> ${text}` } } }));
  await until(`an answer to "${text}"`, () => posts.length > n); await Bun.sleep(400);
};
const read = async <T>(f: (db: any) => Promise<T>) => { const d = await openDatabase(file); try { return await f(d.db); } finally { await d.close(); } };
const sessions = () => read(db => db.selectFrom("sessions").select(["id", "chat_id", "ended_at"]).where("chat_id", "like", "CROOM:300.1%").execute()) as Promise<any[]>;
const layers = () => read(db => db.selectFrom("messages").select(["sender_id", "content", "active"]).where("sender_id", "like", "turn_context:%").orderBy("id").execute()) as Promise<any[]>;
const kv = (key: string) => read(async db => (await db.selectFrom("kv").select("value").where("key", "=", key).executeTakeFirst())?.value) as Promise<string | undefined>;

async function typescript(work: () => Promise<void>, first = false, extras = "MIRA-EXTRAS") {
  server = "TypeScript";
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(file) });
  if (first) for (const [k, v] of Object.entries({ "config:default": config, "portal:model_presets": presets, "access:default:slack-users": ["UOWNER", "UMATE"], "access:default:slack-admins": ["UOWNER"] })) await runtime.store.setKv(k, JSON.stringify(v));
  const modules = new ModuleHost({ runtime, modules: [createSlack({ apiUrl: `${base}/slack` })], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, modules, portalApiCall: async () => presets, fetch: (_url: any, init: any) => fetch(`${base}/openai`, init) });
  // Reading the settings is where a server that doesn't know them would refuse.
  const live = await new ConfigStore(runtime.store).get(); if (!first) check("the TypeScript still reads the person's extras after Blood", live.slack.people[0].extras === extras, live.slack);
  modules.start(); await until("the TypeScript's Slack", () => sockets.length === 1); await work(); modules.stop(); await until("it to leave", () => !sockets.length); await until("its turns", () => !runtime.busy); await runtime.close();
}
async function blood(work: () => Promise<void>) {
  server = "Blood";
  const probe = Bun.serve({ port: 0, fetch: () => new Response() }), port = probe.port; await probe.stop(true); const log = openSync(join(top, "log"), "a");
  const p = spawn(process.argv[2]!, [], { cwd: home, stdio: ["ignore", log, log], env: { PATH: "/usr/bin:/bin", HOME: top, NAKO_BLOOD_BACKGROUND: "1", NAKO_DRAIN_TIMEOUT_S: "0", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: file, NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: base, NAKO_BLOOD_SLACK_API: `${base}/slack` } });
  const gone = new Promise<void>(done => p.once("exit", () => done()));
  try { await until("Blood's Slack", () => sockets.length === 1); await work(); } finally { p.kill("SIGTERM"); await gone; }
  await until("it to leave", () => !sockets.length);
}
/** The conversation without the ids and times that differ between any two requests. */
const talk = (c: Call) => c.input.map(m => `${m.role ?? m.type}: ${typeof m.content === "string" ? m.content : (m.content ?? []).map((p: any) => p.text ?? "").join("")}`);

try {
  const both = async (n: number) => { await say("UMATE", `mate ${n}`); await say("UOWNER", `owner ${n}`); };
  await typescript(() => both(1), true); const before = await layers(), settings = await kv("config:default");
  await blood(() => both(2)); const middle = await layers();
  await typescript(() => both(3)); const after = await layers();
  check("each server answered both people", calls.map(c => c.by).join() === "TypeScript,TypeScript,Blood,Blood,TypeScript,TypeScript" && posts.join() === "answer 1,answer 2,answer 3,answer 4,answer 5,answer 6", [calls.map(c => c.by), posts]);
  const rooms = await sessions(); check("the thread stayed one session, still open", rooms.length === 1 && rooms[0].chat_id === "CROOM:300.1:shared" && rooms[0].ended_at === null, rooms);
  check("every kind of context is saved in its own layer", ["place", "person:UMATE", "person:UOWNER", "owner"].every(k => before.some(r => r.sender_id === `turn_context:${k}`)), before.map(r => r.sender_id));
  check("Blood adds no layer the TypeScript already saved, and the TypeScript none after Blood", JSON.stringify(middle) === JSON.stringify(before) && JSON.stringify(after) === JSON.stringify(before), [before, middle, after].map(rows => rows.map(r => [r.sender_id, r.content.slice(0, 200)])));
  for (let i = 1; i < calls.length; i++) {
    const was = talk(calls[i - 1]!), now = talk(calls[i]!);
    check(`request ${i + 1} (${calls[i]!.by}) goes on from request ${i} (${calls[i - 1]!.by})`, was.every((line, k) => now[k] === line) && now.length > was.length, [was.find((line, k) => now[k] !== line), now.find((line, k) => was[k] !== line && k < was.length)]);
    check(`with the same instructions and tools`, calls[i]!.system === calls[0]!.system && calls[i]!.tools.join() === calls[0]!.tools.join(), [calls[i]!.tools.filter(t => !calls[0]!.tools.includes(t)), calls[0]!.tools.filter(t => !calls[i]!.tools.includes(t)), calls[i]!.system.length, calls[0]!.system.length]);
  }
  const all = JSON.stringify(calls); check("the extras and shared notes are in it", ["MIRA-EXTRAS", "TEAM-DEFAULTS", "TEAM-NOTES", "ROOM-RULES", "OWNER-FILE"].every(w => all.includes(w)) && !JSON.stringify(calls[0]).includes("OWNER-FILE"));
  check("the skills list and the owner's own wording are in it", ["MADE-UP-SKILL", "OWN-LOOKUP", "OWN-RULES", "OWN-SLACK", "OWN-OWNER", "OWN-SHARED", "OWN-EXTRAS"].every(w => all.includes(w)));
  check("and nothing below the owner-only marks", !all.includes("PRIVATE-"), all.match(/PRIVATE-\w+/g));
  check("the settings are unchanged", await kv("config:default") === settings, await kv("config:default"));
  check("Slack turned nothing down", !faults.length, faults);

  // Extras edited in Blood's time move the thread, and the TypeScript goes on in the new one.
  await blood(async () => {
    const d = await openDatabase(file); await d.db.updateTable("kv").set({ value: settings!.replace("MIRA-EXTRAS", "MIRA-CHANGED") }).where("key", "=", "config:default").execute(); await d.close();
    const n = posts.length; await say("UMATE", "after the change"); await until("the new thread's answer", () => posts.length > n);
  });
  const moved = await sessions(), open = moved.filter(r => r.ended_at === null); check("changed extras move the thread to a fresh session on Blood", moved.length === 2 && open.length === 1, moved);
  await typescript(() => say("UMATE", "back again"), false, "MIRA-CHANGED");
  const last = await sessions(); check("which the TypeScript then goes on with", last.length === 2 && JSON.stringify(calls.at(-1)).includes("MIRA-CHANGED") && JSON.stringify(calls.at(-1)).includes("after the change"), [last, talk(calls.at(-1)!).map(t => t.slice(0, 150))]);
  const sound = await openDatabase(file); const { sql } = await import(join(resolve(process.argv[3]!), "agent/node_modules/kysely/dist/index.js")).catch(() => ({ sql: undefined })) as any;
  if (sql) check("the database is sound", JSON.stringify((await sql`pragma integrity_check`.execute(sound.db)).rows).includes("ok")); await sound.close();
} catch (e) { check(`it stopped before the end: ${e}`, false, [posts, faults, readFileSync(join(top, "log"), { encoding: "utf8", flag: "a+" }).slice(-1200)]); }
await fake.stop(true); rmSync(top, { recursive: true, force: true }); console.log(`${bad} wrong`); process.exit(bad ? 1 : 0);
