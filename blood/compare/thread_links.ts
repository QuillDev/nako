/**
 * `find_my_slack_thread` on both servers: the TypeScript gateway with its real agent, and a built Blood server, each with its own made-up home
 * and its own pretend Slack and model. Both get the same messages, and every answer, tool offer and post is compared.
 *
 * Run from blood/: bun compare/thread_links.ts <server binary> <TypeScript checkout>
 * The checkout needs `bun install` in its agent/ and portal/server/. Every person, token and message is made up.
 */
import "./offline.ts";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { slackFault } from "./strict.ts";

const [binary, checkout] = process.argv.slice(2).map(p => resolve(p)) as [string, string], from = (path: string) => import(join(checkout, path));
const { openDatabase } = await from("agent/src/db/database.ts"), { createSlack } = await from("portal/server/gateway/modules/slack/index.ts"), { ModuleHost } = await from("portal/server/gateway/modules/host.ts");
const { NakoRuntime } = await from("portal/server/gateway/runtime.ts"), { createAgentFacade } = await from("portal/server/gateway/facade.ts");
const SIDES = ["TypeScript", "Blood"] as const; type Side = typeof SIDES[number];
const TOOL = "find_my_slack_thread", LINK = "https://slack.com/archives/C2/p12123456?thread_ts=10.000000&cid=C2", top = mkdtempSync(join(tmpdir(), "nako-links-"));
const until = async (f: () => unknown, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await f()) return true; return false; };
let bad = 0;

/** One side's pretend Slack and model. `state` is what Slack says and `midway` runs once the tool has answered, before the model's reply. */
function world() {
  const state = { shared: false, open: false, reply: { ts: "12.123456", thread_ts: "10.000000", user: "UMATE", text: "blue posters for a surprise" } as any, readers: ["UOWNER", "UMATE", "USTAFF"] };
  const w = { state, posts: [] as any[], calls: [] as any[], asked: [] as any[], rejected: [] as unknown[], sock: undefined as any, midway: undefined as (() => Promise<unknown>) | undefined, base: "" };
  const ev = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req, srv) {
    const path = new URL(req.url).pathname; if (req.headers.get("upgrade") === "websocket") return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
    const raw = await req.text(); let b: any; try { b = JSON.parse(raw); } catch { b = Object.fromEntries(new URLSearchParams(raw)); }
    if (path.startsWith("/slack/")) {
      const method = path.slice(7), fault = slackFault(method, (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded"), b);
      if (fault) { w.rejected.push([method, fault, raw]); return Response.json({ ok: false, error: fault }); }
      if (method === "chat.postMessage") w.posts.push(b);
      const id = b.user ?? b.users;
      return Response.json({ ok: true, ...({
        "auth.test": { team_id: "TEAM", user_id: "UBOT", bot_id: "BSELF" }, "apps.connections.open": { url: `ws://127.0.0.1:${server.port}/socket` },
        "users.info": { user: { id, name: "x", real_name: id === "UMATE" ? "Mira Lee" : "Sky Doe", team_id: "TEAM", is_bot: false, deleted: false, is_restricted: false, is_ultra_restricted: false } },
        "conversations.info": { channel: { id: b.channel, is_member: true, is_shared: state.shared, is_ext_shared: false, is_im: false, is_mpim: false, is_private: b.channel !== "C2" || !state.open, is_channel: true } },
        "conversations.members": { members: b.channel === "C2" ? state.readers : ["UOWNER", "UMATE", "USTAFF"] }, "conversations.open": { channel: { id: "D7" } }, "conversations.history": { messages: [] },
        "conversations.replies": { messages: b.channel === "C2" ? [{ ts: "10.000000", user: "UOWNER", text: "private parent, blue posters" }, state.reply] : [] }, "chat.postMessage": { ts: `900.${String(w.posts.length).padStart(6, "0")}` },
      } as any)[method] });
    }
    // The model looks for the phrase the message puts in quotes, reading _ as a space, through `tool_call` when the tool isn't listed, then posts what it was told.
    w.asked.push(b); const items: any[] = b.input ?? [], at = items.findLastIndex(m => m.role === "user"), done = items.slice(at + 1).filter(m => m.type === "function_call_output"), names = (b.tools ?? []).map((t: any) => t.name);
    const words = JSON.stringify(items[at] ?? "").replaceAll("\\", ""), query = [...words.matchAll(/look for '(.*?)'/g)].at(-1)?.[1]?.replace("_", " "); let call: any, text = names.length ? "just chatting" : "RESPOND";
    if (done.length) { const act = w.midway; w.midway = undefined; await act?.(); text = `told: ${typeof done.at(-1).output === "string" ? done.at(-1).output : JSON.stringify(done.at(-1).output)}`; }
    else if (query) { const listed = names.includes(TOOL); w.calls.push(listed ? "listed" : "not listed"); call = listed ? [TOOL, { query }] : ["tool_call", { calls: [{ name: TOOL, arguments: { query } }] }]; }
    const item = call && { type: "function_call", id: "f", call_id: `c${w.asked.length}`, name: call[0], arguments: JSON.stringify(call[1]) };
    return new Response((item ? ev("response.output_item.added", { output_index: 0, item: { ...item, arguments: "" } }) + ev("response.function_call_arguments.delta", { output_index: 0, delta: item.arguments }) + ev("response.output_item.done", { output_index: 0, item })
      : ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: text })) + ev("response.completed", { response: { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } }), { headers: { "content-type": "text/event-stream" } });
  }, websocket: { open(ws) { w.sock = ws; ws.send('{"type":"hello"}'); }, message() {} } });
  w.base = `http://127.0.0.1:${server.port}`; return w;
}
const worlds = { TypeScript: world(), Blood: world() }, homes = { TypeScript: join(top, "ts"), Blood: join(top, "blood") }, runtimes = {} as Record<Side, any>;
const RULE = { team: "TEAM", user: "UMATE", channel: "C1", source: "C2" };
const slack = (more: object = {}) => ({ coworker_access: true, team_preset: "tp", default_profile: { team: "TEAM", permissions: "Find my own threads." }, thread_links: [RULE], ...more });
const both = async (f: (s: Side) => unknown) => { await Promise.all(SIDES.map(async s => await f(s))); };
const set = async (s: Side, more: object = {}) => { await runtimes[s].config.update((c: any) => { c.slack = slack(more); }); };
let count = 100; const next = () => `${++count}.000000`;
const send = (s: Side, ts: string, text: string, user: string, thread?: string, type = "message") => worlds[s].sock.send(JSON.stringify({ type: "events_api", envelope_id: `${ts}${type}`, payload: { team_id: "TEAM", event: { type, channel: "C1", ...(type === "message" && { channel_type: "channel" }), user, ts, text, ...(thread && { thread_ts: thread }) } } }));
/** What one side did with a message: how the tool was offered, then each post with where it went and whether previews were off. The TypeScript gives its refusal no words. */
const seen = (s: Side, calls: number, posts: number) => ({ offered: worlds[s].calls.slice(calls), posts: worlds[s].posts.slice(posts).map(p => ({ text: p.text.replace('"error":"Slack chat unavailable"', '"error":""'), thread: p.thread_ts ?? null, plain: p.unfurl_links === false && p.unfurl_media === false })) });
const FAILED = "no post";
/** Sends one message to both and compares. `want` is what every answer must hold, or FAILED when nothing may be posted. */
const ask = async (what: string, want: string, offered: string | null, o: { user?: string; text?: string; type?: string; thread?: string; midway?: (s: Side) => unknown } = {}) => {
  const ts = next(), got = {} as Record<Side, ReturnType<typeof seen>>;
  await both(async s => {
    const w = worlds[s], posts = w.posts.length, calls = w.calls.length, ended = w.asked.length; w.midway = o.midway && (async () => { await o.midway!(s); });
    send(s, ts, o.text ?? "<@UBOT> look for 'blue posters'", o.user ?? "UMATE", o.thread, o.type); if (want === FAILED) { if (offered) await until(() => w.asked.length >= ended + 2); await Bun.sleep(2000); } else { await until(() => w.posts.length > posts); await Bun.sleep(400); }
    got[s] = seen(s, calls, posts);
  });
  const right = (s: Side) => (want === FAILED ? !got[s].posts.length : got[s].posts.length === 1 && got[s].posts[0]!.text.includes(want) && (want === LINK || !got[s].posts[0]!.text.includes("slack.com/archives"))) && JSON.stringify(got[s].offered) === JSON.stringify(offered ? [offered] : []);
  const ok = SIDES.every(right) && JSON.stringify(got.TypeScript) === JSON.stringify(got.Blood); if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got, null, 1));
};
let blood: Bun.Subprocess | undefined, live: any; const errors: unknown[] = [];
try {
  for (const s of SIDES) {
    mkdirSync(homes[s]); writeFileSync(join(homes[s], ".env"), "OPENAI_API_KEY=fake\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\n");
    const r = runtimes[s] = new NakoRuntime({ rootHome: homes[s], database: await openDatabase(join(homes[s], "nako.db")) });
    await r.config.set({ model: { provider: "openai", default: "m" }, slack: slack(), modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } } } });
    await r.access.add("slack-users", ["UOWNER", "UMATE", "USTAFF"]); await r.access.add("slack-admins", ["UOWNER"]);
    await r.store.setKv("portal:model_presets", JSON.stringify([{ id: "tp", name: "Team", pick: { provider: "openai", model: "m", effort: "low" } }]));
    await r.platformLog.record({ platform: "slack", channel: "C2", kind: "message", messageId: "12.123456", threadId: "10.000000", userId: "UMATE", text: "blue posters for a surprise" });
  }
  const ts = runtimes.TypeScript, w = worlds.TypeScript;
  live = new ModuleHost({ runtime: ts, modules: [createSlack({ apiUrl: `${w.base}/slack` })], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
  ts.facade = createAgentFacade(ts, { modules: live, onSendMessage: async () => ({ ok: true }), portalApiCall: async (_: unknown, path: string) => path === "/team-members" ? [] : [{ id: "tp", name: "Team", pick: { provider: "openai", model: "m", effort: "low", speed: "" } }],
    fetch: (url: any, init: any) => { const u = new URL(String(url)); return fetch(u.hostname === "127.0.0.1" ? u : `${w.base}/model${u.pathname}`, init); } }); live.start();
  const spare = Bun.serve({ port: 0, fetch: () => new Response() }), port = spare.port!; await spare.stop(true); const log = openSync(join(top, "log"), "a");
  blood = Bun.spawn([binary], { cwd: top, stdout: log, stderr: log, env: { PATH: "/usr/bin:/bin", HOME: top, NAKO_DRAIN_TIMEOUT_S: "0", NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(homes.Blood, "nako.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: worlds.Blood.base, NAKO_BLOOD_SLACK_API: `${worlds.Blood.base}/slack` } });
  if (!await until(() => SIDES.every(s => worlds[s].sock))) throw Error("a side never connected"); await Bun.sleep(500);
  const NO = "Use a literal phrase", GONE = "nknown tool";
  await ask("a teammate with a rule gets their own link", LINK, "listed"); await ask("also when Slack sends it as a mention", LINK, "listed", { type: "app_mention" });
  await ask("in a thread too", LINK, "listed", { thread: "70.000000" }); await ask("someone without a rule has no such tool", GONE, "not listed", { user: "USTAFF" });
  await ask("a phrase the message doesn't say is refused", NO, "listed", { text: "<@UBOT> look for 'blue_posters'" });
  for (const [what, change] of [["someone else wrote it", { user: "USTAFF" }], ["it was edited", { text: "edited" }], ["an app wrote it", { bot_id: "B1" }]] as const) { const was = worlds.Blood.state.reply; await both(s => { worlds[s].state.reply = { ...was, ...change }; }); await ask(`no link when ${what}`, '"links":[]', "listed"); await both(s => { worlds[s].state.reply = was; }); }
  await both(s => { worlds[s].state.readers = ["UOWNER", "UMATE"]; }); await ask("nor when someone here can't see the other channel", "told: ", "listed"); await both(s => { worlds[s].state.readers = ["UOWNER", "UMATE", "USTAFF"]; });
  await both(s => { worlds[s].state.open = true; }); await ask("nor when the other channel is public", "told: ", "listed"); await both(s => { worlds[s].state.open = false; });
  await both(s => { worlds[s].state.shared = true; }); await ask("a channel outsiders can see gets silence", FAILED, null); await both(s => { worlds[s].state.shared = false; });
  await ask("the answer is held when the rule goes while the turn runs", FAILED, "listed", { midway: s => set(s, { thread_links: [] }) }); await both(s => set(s));
  await ask("and when someone leaves the other channel", FAILED, "listed", { midway: s => { worlds[s].state.readers = ["UOWNER", "UMATE"]; } }); await both(s => { worlds[s].state.readers = ["UOWNER", "UMATE", "USTAFF"]; });
  await ask("with nothing given out, a changed setting doesn't hold it", "told: ", "listed", { text: "<@UBOT> look for 'red posters'", midway: s => set(s, { free_channels: [] }) }); await both(s => set(s));
  await both(s => set(s, { draft_channels: { C1: { team: "TEAM", feedback_bot: "BREPORT", requesters: ["UMATE"], repo: "example/shop", id: 1, base: "develop", roots: ["src/"], app_id: 1, installation: 2, key: "K", preset: "tp", allow_same_repo: true } } }));
  await ask("a message that may ask for a code change has no such tool", GONE, "not listed"); await both(s => set(s, { thread_links: [{ ...RULE, team: "TOTHER" }] })); await ask("nor does a rule for another workspace give it", GONE, "not listed");
  await both(s => set(s, { shared_threads: "all" })); await ask("in a shared thread it works through search", LINK, "not listed", { thread: "71.000000" }); await ask("and still not for someone else there", GONE, "not listed", { thread: "71.000000", user: "USTAFF" });
  // Someone else speaks after the links came back, before the answer.
  const joins = (thread: string, then?: (s: Side) => unknown) => async (s: Side) => { send(s, `${count}.500000`, "<@UBOT> thanks both", "USTAFF", thread); await Bun.sleep(1200); await then?.(s); };
  await ask("a second speaker in the thread doesn't lose the link's checks", FAILED, "not listed", { thread: "72.000000", midway: joins("72.000000", s => set(s, { shared_threads: "all", thread_links: [] })) });
  const turned = SIDES.flatMap(s => worlds[s].rejected.map(r => [s, r])); if (turned.length) { bad++; console.log("WRONG Slack turned down calls", JSON.stringify(turned)); }
} catch (e) { bad++; console.log("WRONG it stopped:", String((e as Error).stack ?? e)); }
finally { if (bad) console.log(readFileSync(join(top, "log"), "utf8").slice(-2500)); live?.stop(); blood?.kill("SIGTERM"); await blood?.exited; rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
