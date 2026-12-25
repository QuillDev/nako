/**
 * Files in a scheduled job's output: the TypeScript's scheduler and a built Blood server run the same jobs on one made-up home, one after the other,
 * and every place must get the same words and the same files. Slack, Discord, the model, the people and the files are all made up.
 * bun compare/job_files.ts <server binary> <TypeScript checkout>, after `bun install` in the checkout's agent/ and portal/server/.
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discordFault, slackFault } from "./strict.ts";

if (process.argv.length < 4) { console.log("bun compare/job_files.ts <server binary> <TypeScript checkout>"); process.exit(2); }
const from = (path: string) => import(join(resolve(process.argv[3]!), path));
const { openDatabase } = await from("agent/src/db/database.ts"), { shownFiles } = await from("agent/src/transcript/media.ts"), { CronScheduler } = await from("portal/server/gateway/cron/scheduler.ts"), { PortalLink } = await from("portal/server/gateway/transports/portal-link.ts");
const { createDiscord } = await from("portal/server/gateway/modules/discord/index.ts"), { createSlack } = await from("portal/server/gateway/modules/slack/index.ts"), { ModuleHost } = await from("portal/server/gateway/modules/host.ts"), { NakoRuntime } = await from("portal/server/gateway/runtime.ts");

const top = mkdtempSync(join(tmpdir(), "nako-jobfiles-")), home = join(top, "home"), F = join(top, "files"); for (const d of [home, F, join(home, "cron"), join(home, "scripts"), join(F, "folder")]) mkdirSync(d);
const OWNER = "123456789012345678", socks: Record<string, any[]> = { slack: [], discord: [] }, NOTE = "(a file couldn't be attached here.)", TOKENS = /fake-/;
let bad = 0; const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1800)); };
const until = async (what: string, f: () => any, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await f()) return true; check(`waited for ${what}`, false); return false; };
const data: Record<string, Buffer> = { "chart.png": Buffer.from([137, 80, 78, 71, 0, 255, 13, 10]), "plan one.txt": Buffer.from("made-up plan é\n"), "locked.txt": Buffer.from("no"), "other.txt": Buffer.from("never named") };
for (const [name, bytes] of Object.entries(data)) writeFileSync(join(F, name), bytes); chmodSync(join(F, "locked.txt"), 0); symlinkSync(join(F, "chart.png"), join(F, "link.png"));

type Seen = { at: string; text: string; files: string[] };
let seen: Seen[] = []; const rejected: unknown[] = [], carried: string[] = []; let uploads = new Map<string, { name: string; length: number; hash: string }>(), landed: Record<string, string> = {}, count = 0;
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex").slice(0, 12), named = (n: string) => `${n} ${hash(data[n === "link.png" ? "chart.png" : n]!)}`;
const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req, server) {
  const path = new URL(req.url).pathname, kind = req.headers.get("content-type") ?? "";
  if (req.headers.get("upgrade") === "websocket") return server.upgrade(req, { data: { name: path.includes("slack") ? "slack" : "discord" } }) ? undefined : new Response(null, { status: 400 });
  if (path.startsWith("/slack-files/upload/")) {
    const up = uploads.get(path.split("/").at(-1)!), bytes = new Uint8Array(await req.arrayBuffer()); if (TOKENS.test(req.headers.get("authorization") ?? "")) carried.push(path);
    if (!up || up.length !== bytes.length) { rejected.push([path, up, bytes.length]); return new Response("no", { status: 400 }); } up.hash = hash(bytes); return new Response("OK");
  }
  if (path.startsWith("/discord/") && kind.startsWith("multipart/form-data")) {
    const form = await req.formData(), said = JSON.parse(String(form.get("payload_json"))), files: string[] = [];
    for (const [key, v] of form.entries()) if (v instanceof Blob) { if (key !== `files[${files.length}]`) rejected.push([path, key]); files.push(`${(v as File).name} ${hash(new Uint8Array(await v.arrayBuffer()))}`); }
    if (JSON.stringify(said.allowed_mentions) !== '{"parse":[]}') rejected.push([path, said]); seen.push({ at: `discord ${path.split("/")[3]}`, text: said.content, files }); return Response.json({ id: String(9000 + ++count) });
  }
  const raw = await req.text(); let body: any = {}; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
  if (path.startsWith("/discord/")) {
    const room = path.split("/")[3]!; if (path === "/discord/users/@me/channels") return Response.json({ id: body.recipient_id === OWNER ? "102" : "101", type: 1 });
    if (/^\/discord\/channels\/10[12]$/.test(path) && req.method === "GET") return Response.json({ id: room, type: 1, recipients: [{ id: room === "101" ? "202" : OWNER, username: "sky" }] });
    if (path.endsWith("/typing")) return new Response(null, { status: 204 });
    const fault = path.endsWith("/messages") ? discordFault(kind, body) : 404; if (fault) { rejected.push([req.method, path, raw]); return Response.json({}, { status: fault }); }
    seen.push({ at: `discord ${room}`, text: body.content, files: [] }); return Response.json({ id: String(9000 + ++count), channel_id: room });
  }
  if (path.startsWith("/slack/")) {
    const method = path.slice(7), ok = (more: object = {}) => Response.json({ ok: true, ...more }), at = (channel: string) => `slack ${channel} ${body.thread_ts ?? ""}`.trim();
    if (method === "files.getUploadURLExternal") { const id = `F${++count}`; uploads.set(id, { name: body.filename, length: Number(body.length), hash: "" }); return ok({ file_id: id, upload_url: `https://files.slack.com/upload/v1/${id}` }); }
    if (method === "files.completeUploadExternal") { seen.push({ at: at(body.channel_id), text: body.initial_comment ?? "", files: body.files.map((f: any) => `${f.title} ${uploads.get(f.id)!.hash}`) }); for (const f of body.files) landed[f.id] = body.channel_id; return ok(); }
    if (method === "files.info") return ok({ file: { id: body.file, shares: { public: { [landed[body.file]!]: [{ ts: `901.${++count}` }] } } } });
    const fault = slackFault(method, kind.startsWith("application/x-www-form-urlencoded"), body); if (fault) { rejected.push([method, fault, raw]); return Response.json({ ok: false, error: fault }); }
    if (method === "chat.postMessage") seen.push({ at: at(body.channel), text: body.text, files: [] });
    const user = body.user ?? body.users;
    return ok(({ "auth.test": { team_id: "TEAM", user_id: "UBOT", bot_id: "BSELF" }, "apps.connections.open": { url: `ws://127.0.0.1:${fake.port}/slack-socket` },
      "users.info": { user: { id: user, name: "x", real_name: "Mira Lee", team_id: "TEAM", is_bot: false, deleted: false, is_restricted: false, is_ultra_restricted: false } },
      "conversations.info": { channel: { id: body.channel, is_member: true, is_shared: false, is_ext_shared: false, is_im: false, is_mpim: false, is_private: true, is_channel: true } },
      "conversations.members": { members: ["UOWNER", "UMATE"] }, "conversations.open": { channel: { id: user === "UOWNER" ? "D1" : "D7" } }, "conversations.history": { messages: [] }, "conversations.replies": { messages: [] }, "chat.postMessage": { ts: `900.${++count}` } } as any)[method]);
  }
  // The model calls the tool a message names, and otherwise says what a job's prompt asks for.
  const items: any[] = body.input ?? [], last = items.findLastIndex(m => m.role === "user"), done = items.slice(last + 1).some(m => m.type === "function_call_output"), content = items[last]?.content, words = typeof content === "string" ? content : (content ?? []).map((c: any) => c.text ?? "").join("");
  const run = /RUN (\S+) END/.exec(words), say = /SAY<<([\s\S]*?)>>/.exec(words), ev = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  const item = run && !done && { type: "function_call", id: "f", call_id: `c${++count}`, name: "tool_call", arguments: JSON.stringify({ calls: [{ name: "cronjob_manage", arguments: { action: "run", job_id: run[1] } }] }) };
  return new Response((item ? ev("response.output_item.added", { output_index: 0, item: { ...item, arguments: "" } }) + ev("response.function_call_arguments.delta", { output_index: 0, delta: item.arguments }) + ev("response.output_item.done", { output_index: 0, item })
    : ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: say?.[1] ?? "done" })) + ev("response.completed", { response: { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } }), { headers: { "content-type": "text/event-stream" } });
}, websocket: {
  open(ws: any) { socks[ws.data.name]!.push(ws); ws.send(JSON.stringify(ws.data.name === "slack" ? { type: "hello" } : { op: 10, d: { heartbeat_interval: 41250 } })); },
  message(ws: any, m) { const v = JSON.parse(String(m)); if (v.op === 2) { ws.data.ready = true; ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "S", resume_gateway_url: `ws://127.0.0.1:${fake.port}/discord-socket`, user: { id: "900" } } })); } if (v.op === 1) ws.send('{"op":11}'); },
  close(ws: any) { socks[ws.data.name] = socks[ws.data.name]!.filter(s => s !== ws); },
} });
const base = `http://127.0.0.1:${fake.port}`, connected = () => socks.slack!.length === 1 && socks.discord!.some(s => s.data.ready);
writeFileSync(join(home, ".env"), "OPENAI_API_KEY=fake\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\nSLACK_HOME_CHANNEL=C2\nDISCORD_HOME_CHANNEL=105\n");
const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(join(home, "nako.db")) }), { store } = runtime;
const config = { model: { provider: "openai", default: "m" }, slack: { coworker_access: true, team_preset: "tp", shared_threads: ["C3"], default_profile: { team: "TEAM", permissions: "read" } },
  modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } }, discord: { enabled: true, settings: { my_account: OWNER } } } };
for (const [k, v] of Object.entries({ "config:default": config, "portal:model_presets": [{ id: "tp", name: "Team", pick: { provider: "openai", model: "m", effort: "low" } }], "portal:role:ann": "user",
  "access:default:slack-users": ["UOWNER", "UMATE"], "access:default:slack-admins": ["UOWNER"], "access:default:discord-users": [OWNER, "202"], "access:default:discord-owners": [OWNER] })) await store.setKv(k, typeof v === "string" ? v : JSON.stringify(v));
runtime.facade = { runTurn: async () => ({ text: "hello", outcome: "success" }) } as any;
/** The TypeScript uploads straight to Slack's own address, which only the stand-in answers here. */
const near = ((u: any, i: any) => { const s = String(u).replace("https://files.slack.com/", `${base}/slack-files/`); if (!s.startsWith(base)) throw Error("not dialed: " + s); return fetch(s, i); }) as typeof fetch;
const modules = new ModuleHost({ runtime, modules: [createSlack({ apiUrl: `${base}/slack`, fetch: near }), createDiscord({ apiUrl: `${base}/discord`, gatewayUrl: `ws://127.0.0.1:${fake.port}/discord-socket`, fetch: near })], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
const db = new Database(join(home, "nako.db")); db.run("pragma busy_timeout=5000");
const inbox = () => (db.query("select m.id, m.content, m.session_id s from messages m join sessions s on s.id=m.session_id where s.source='portal' and s.chat_id='inbox' order by m.id").all() as any[]);
let blood: ReturnType<typeof spawn> | undefined, port = 0;
const api = (path: string, more: any = {}) => fetch(`http://127.0.0.1:${port}/api/${path}`, { ...more, headers: { authorization: "Bearer made-up", ...more.headers } });

try {
  modules.start(); await until("the TypeScript to connect", connected);
  socks.slack![0].send(JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { team_id: "TEAM", event: { type: "message", channel_type: "channel", ts: "101.1", user: "UMATE", channel: "C1", text: "<@UBOT> hi" } } }));
  socks.discord![0].send(JSON.stringify({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { id: "7001", channel_id: "101", content: "hi", author: { id: "202", username: "sky" } } })); await until("both chats to be answered", () => seen.length === 2);
  const chat = (source: string) => (db.query("select chat_id c from sessions where source=?").get(source) as any).c as string, mate = chat("slack"), sky = chat("discord");
  const M = (n: string) => `MEDIA:${join(F, n)}`, both = `Here it is\n${M("chart.png")}\n${M("plan one.txt")}`, one = `Here it is\n${M("chart.png")}`;
  type Job = { id: string; deliver: string; text: string; files: string[]; more?: any };
  const C = "chart.png", P = "plan one.txt";
  const jobs: Job[] = [
    { id: "home", deliver: "slack", text: both, files: [C, P] }, { id: "thread", deliver: "slack:C2:55.1", text: one, files: [C] }, { id: "channel", deliver: "slack:C2", text: M(C), files: [C] }, { id: "me", deliver: "slack:me", text: one, files: [C] },
    { id: "quoted", deliver: "slack:C2", text: `Look\n  MEDIA: "${join(F, P)}"  \nend`, files: [P] }, { id: "link", deliver: "slack:C2", text: `Look\n${M("link.png")}`, files: ["link.png"] }, { id: "twice", deliver: "slack:C2", text: `${one}\n${M(C)}`, files: [C, C] },
    { id: "fenced", deliver: "slack:C2", text: `\`\`\`\n${M(C)}\n\`\`\`\nafter`, files: [C] }, { id: "inline", deliver: "slack:C2", text: `see ${M(C)} there`, files: [] },
    { id: "long", deliver: "slack:C2", text: `${"many words here ".repeat(900)}\n${M(C)}`, files: [C] }, { id: "table", deliver: "slack:C2", text: `| a | b |\n|---|---|\n| x | 1 |\n\n${M(C)}`, files: [C] },
    { id: "gone", deliver: "slack:C2", text: `Look\n${M("nope.png")}\n${M(C)}`, files: [C] }, { id: "folder", deliver: "slack:C2", text: `Look\n${M("folder")}`, files: [] },
    { id: "ownerdm", deliver: "origin", text: one, files: [C], more: { origin: { platform: "slack", chat_id: "D1:owner:UOWNER" } } }, { id: "ownerthread", deliver: "origin", text: one, files: [C], more: { origin: { platform: "slack", chat_id: "C1:17.1:owner-channel:UOWNER" } } },
    { id: "mate", deliver: "origin", text: both, files: [], more: { origin: { platform: "slack", chat_id: mate } } }, { id: "shared", deliver: "origin", text: both, files: [], more: { origin: { platform: "slack", chat_id: "C3:17.1:shared" } } },
    { id: "forged", deliver: "origin", text: both, files: [], more: { origin: { platform: "slack", chat_id: "C1:17.1:owner:UMATE" } } }, { id: "forgedchannel", deliver: "origin", text: both, files: [], more: { origin: { platform: "slack", chat_id: "C1:17.1:owner-channel:UMATE" } } },
    { id: "dhome", deliver: "discord", text: both, files: [C, P] }, { id: "dfile", deliver: "discord:105", text: M(C), files: [C] }, { id: "dme", deliver: "discord:me", text: one, files: [C] }, { id: "dlong", deliver: "discord:105", text: `${"many words here ".repeat(300)}\n${M(C)}`, files: [C] },
    { id: "dgone", deliver: "discord:105", text: `Look\n${M("nope.png")}`, files: [] }, { id: "downer", deliver: "origin", text: one, files: [C], more: { origin: { platform: "discord", chat_id: `102:owner:${OWNER}` } } },
    { id: "dmate", deliver: "origin", text: one, files: [C], more: { origin: { platform: "discord", chat_id: sky } } }, { id: "dforged", deliver: "origin", text: one, files: [], more: { origin: { platform: "discord", chat_id: "101:owner:202" } } },
    { id: "everywhere", deliver: "slack:C2,discord:105,portal", text: both, files: [C, P, C, P] }, { id: "portal", deliver: "portal", text: `${both}\nand \`${M("other.txt")}\``, files: [] }, { id: "agent", deliver: "slack:C2", text: one, files: [C], more: { no_agent: false, prompt: `SAY<<${one}>>`, script: null } },
  ];
  const cut: Job[] = [{ id: "mateout", deliver: "origin", text: both, files: [], more: { origin: { platform: "slack", chat_id: mate } } }, { id: "dmateout", deliver: "origin", text: one, files: [], more: { origin: { platform: "discord", chat_id: sky } } }];
  const locked: Job[] = [{ id: "locked", deliver: "slack:C2", text: `Look\n${M("locked.txt")}\n${M(C)}`, files: [C] }, { id: "dlocked", deliver: "discord:105", text: `Look\n${M("locked.txt")}\n${M(C)}`, files: [C] }];
  const all = [...jobs, ...cut, ...locked], file = join(home, "cron/jobs.json"); for (const j of all) writeFileSync(join(home, `scripts/${j.id}.sh`), `cat <<'MADE_UP_END'\n${j.text}\nMADE_UP_END\n`);
  const fresh = () => writeFileSync(file, JSON.stringify({ jobs: all.map(j => ({ id: j.id, name: j.id, script: `${j.id}.sh`, no_agent: true, deliver: j.deliver, schedule: { kind: "interval", minutes: 600 }, next_run_at: "2999-01-01T00:00:00Z", ...j.more })) }));
  const error = (id: string) => JSON.parse(readFileSync(file, "utf8")).jobs.find((j: any) => j.id === id).last_delivery_error ?? null;
  type Got = { seen: Seen[]; portal: string[]; error: string | null }; const ts: Record<string, Got> = {}, mine: Record<string, Got> = {};
  const access = (on: boolean) => { for (const [k, v] of [["slack-users", on ? ["UOWNER", "UMATE"] : ["UOWNER"]], ["discord-users", on ? [OWNER, "202"] : [OWNER]]] as const) db.query("update kv set value=? where key=?").run(JSON.stringify(v), `access:default:${k}`); };
  const each = async (into: Record<string, Got>, run: (id: string) => Promise<unknown>) => { fresh(); for (const j of all) { if (j === cut[0]) access(false); if (j === locked[0]) access(true); seen = []; const n = inbox().length; await run(j.id); into[j.id] = { seen, portal: inbox().slice(n).map(r => r.content), error: error(j.id) }; } };

  const link = new PortalLink(runtime, { portalDir: join(top, "portal"), localUrl: "http://127.0.0.1:9", token: "made-up" });
  const scheduler = new CronScheduler({ rootHome: home, run: async (job: any) => ({ text: /SAY<<([\s\S]*?)>>/.exec(job.prompt)![1]!, ok: true }),
    deliverers: () => ({ portal: async (to: any, text: string) => { await link.post(to.chatId ?? "inbox", text); }, ...Object.fromEntries(modules.platforms().map((n: string) => [n, async (to: any, text: string) => { await modules.deliver(n, to, text); }])) }) });
  await each(ts, id => scheduler.runJob(scheduler.findJob(id)!)); modules.stop(); await until("the TypeScript to leave", () => !socks.slack!.length && !socks.discord!.length);

  const probe = Bun.serve({ port: 0, fetch: () => new Response() }); port = probe.port!; await probe.stop(true); const log = openSync(join(top, "log"), "a");
  blood = spawn(resolve(process.argv[2]!), [], { cwd: home, stdio: ["ignore", log, log], env: { PATH: "/usr/bin:/bin", HOME: top, NAKO_BLOOD_PORT: `${port}`, NAKO_BLOOD_DB: join(home, "nako.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: base, NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_CRON: "1", NAKO_DRAIN_TIMEOUT_S: "0",
    NAKO_BLOOD_SLACK_API: `${base}/slack`, NAKO_BLOOD_SLACK_FILES: `${base}/slack-files`, NAKO_BLOOD_DISCORD_API: `${base}/discord`, NAKO_BLOOD_DISCORD_FILES: `${base}/discord-files`, NAKO_BLOOD_DISCORD_GATEWAY: `ws://127.0.0.1:${fake.port}/discord-socket` } });
  await until("Blood to connect", connected); await Bun.sleep(1000);
  await each(mine, async id => { const f = new FormData(); f.set("text", `RUN ${id} END`); await api("sessions", { method: "POST", body: f }); await until(`Blood to run ${id}`, () => JSON.parse(readFileSync(file, "utf8")).jobs.find((j: any) => j.id === id).last_run_at); await Bun.sleep(150); });

  // The TypeScript leaves the line of a file it can't send in the text, which shows people a path on this machine. Blood says a file is missing instead.
  const tidy = (t: string) => { const kept = t.split("\n").filter(l => !l.trimStart().startsWith("MEDIA:")); return kept.length === t.split("\n").length ? t : [...kept, NOTE].join("\n").trim(); };
  const flat = (g: Got) => g.seen.flatMap(s => s.files);
  for (const j of jobs) {
    const a = ts[j.id]!, b = mine[j.id]!; check(`${j.id}: both send the same words and files to the same place`, JSON.stringify(a.seen.map(s => ({ ...s, text: tidy(s.text) }))) === JSON.stringify(b.seen) && JSON.stringify(a.portal) === JSON.stringify(b.portal), [a, b]);
    check(`${j.id}: ${j.files.length ? "the files arrive whole" : "no file goes out"}`, JSON.stringify(flat(b)) === JSON.stringify(j.files.map(named)), flat(b));
  }
  check("a job whose output reached its place has no delivery error", jobs.filter(j => !j.id.includes("forged")).every(j => !mine[j.id]!.error && !ts[j.id]!.error), jobs.map(j => [j.id, mine[j.id]!.error, ts[j.id]!.error]));
  check("a teammate's Slack chat and a shared thread get the words, the note and no path", ["mate", "shared"].every(id => mine[id]!.seen.length === 1 && mine[id]!.seen[0]!.text === `Here it is\n${NOTE}`), [mine.mate, mine.shared]);
  check("an owner's chat key with a teammate's ID gets nothing at all", ["forged", "forgedchannel", "dforged"].every(id => !mine[id]!.seen.length && !ts[id]!.seen.length && mine[id]!.error), [mine.forged, mine.forgedchannel, mine.dforged, ts.forged, ts.dforged]);
  check("a teammate whose access was removed gets nothing, and the job says so", cut.every(j => !mine[j.id]!.seen.length && !ts[j.id]!.seen.length && mine[j.id]!.error), cut.map(j => [mine[j.id], ts[j.id]]));
  // The TypeScript fails the whole delivery here.
  for (const j of locked) check(`${j.id}: a file that can't be read is noted, and the rest arrives`, !flat(ts[j.id]!).length && !!ts[j.id]!.error && !mine[j.id]!.error && JSON.stringify(flat(mine[j.id]!)) === JSON.stringify([named(C)]) && mine[j.id]!.seen[0]!.text === `Look\n${NOTE}`, [ts[j.id], mine[j.id]]);
  check("no path on this machine reaches Slack or Discord as a file line", !Object.values(mine).some(g => g.seen.some(s => /^\s*MEDIA:/m.test(s.text))), mine);
  check("the bot's token never goes with an upload", !carried.length, carried); check("Slack and Discord turned down no call", !rejected.length, rejected.slice(0, 5));

  // Who can open a file a job left in the owner's Portal.
  const row = inbox().at(-1)!, ask = (n: string, more: any = {}, session = row.s) => api(`file?session=${session}&path=${encodeURIComponent(join(F, n))}`, more), shown = shownFiles([{ role: "assistant", text: row.content }]) as Set<string>;
  for (const n of [C, P, "other.txt", "locked.txt"]) { const r = await ask(n); check(`the owner ${shown.has(join(F, n)) ? "opens" : "can't open"} ${n} from Notifications, as in the TypeScript`, shown.has(join(F, n)) ? r.status === 200 && hash(new Uint8Array(await r.arrayBuffer())) === hash(data[n]!) : r.status >= 400, r.status); }
  const p = new Database(join(home, "portal.db")); p.run("pragma busy_timeout=5000"); p.run("insert into members(profile, name, role, status) values('ann', 'ann', 'user', 'active')"); p.run("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(x'01', x'00', 0, 'x', 1, 'ann')");
  p.query("insert into logins values(?, x'01', 1, ?)").run(createHash("sha256").update("login-ann").digest("hex"), Date.now() / 1000 + 9999); p.close();
  const as = (cookie: string) => ({ headers: { authorization: "", origin: `http://127.0.0.1:${port}`, cookie } });
  const me = await api("me", as("portal=login-ann")), hers = await ask(C, as("portal=login-ann")), nobody = await ask(C, as("")); check("a signed-in teammate can't open it, nor can anyone without a login", me.status === 200 && [403, 404].includes(hers.status) && [401, 403].includes(nobody.status), [me.status, hers.status, nobody.status]);
} catch (e) { check("it ran to the end", false, String((e as Error).stack)); }
finally { blood?.kill("SIGKILL"); modules.stop(); await fake.stop(true); if (bad) console.log("Blood's log:", readFileSync(join(top, "log"), "utf8").slice(-1200)); chmodSync(join(F, "locked.txt"), 0o600); rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
