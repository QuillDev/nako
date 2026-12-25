/**
 * What a hosted desktop's viewer hears about Dive while none runs, from the real TypeScript Portal and gateway and from a built Blood server,
 * on one pretend desktop. Every chat, login and program here is made up.
 *
 * Run from blood/: bun compare/dive_off.ts <server binary> <TypeScript checkout> [--raw]
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
const raw = process.argv.includes("--raw"), [binary, checkout] = process.argv.slice(2).filter(a => a !== "--raw").map(p => resolve(p)) as [string, string];
const from = (path: string) => import(join(checkout, path));
const { openDatabase } = await from("agent/src/db/database.ts"), { SessionStore } = await from("agent/src/db/sessions.ts"), { ConfigStore } = await from("agent/src/db/config.ts"), { Store } = await from("portal/server/store/store.ts");
const SIDES = ["TypeScript", "Blood"] as const; type Side = typeof SIDES[number];
const ID = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const top = mkdtempSync(join(tmpdir(), "ndo-")), user = join(top, "user"), run = join(top, "run"), desks = join(user, ".local/share/nako-desks"), bin = join(top, "bin"), data = join(top, "portal"), web = join(top, "web");
const homes = { TypeScript: join(top, "ts"), Blood: join(top, "blood") };
const put = (path: string, text: string, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode }); };
const until = async <T>(f: () => T | Promise<T>, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { try { const v = await f(); if (v) return v; } catch { /* not up yet */ } } return undefined; };
const free = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };
let bad = 0;
const check = (what: string, ok: boolean, got: unknown) => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1500)); };
/** The chat both servers derive for Dive on a desktop. */
const chatOf = (name: string, instance: string) => `skydive-desk-${new Bun.CryptoHasher("sha256").update(JSON.stringify([desks, name, instance])).digest("hex").slice(0, 24)}`;

for (const dir of [user, run, bin, data, web, ...Object.values(homes)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const seat = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => s.upgrade(req) ? undefined : new Response("{}"), websocket: { message(ws, m) { if (m === "acquire") ws.send('{"type":"control-state","state":"active"}'); } } });
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async req => {
  await req.text();
  return new Response([{ delta: { content: "noted" } }, { delta: {}, finish_reason: "stop" }].map(c => `data: ${JSON.stringify({ choices: [{ index: 0, ...c }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
} });
let slot = 7;
/** A desktop as the seat service lays one out, with its display's sockets. */
const desktop = async (name: string, id = "") => {
  const w = join(run, `nako-waydesk-${name}`), n = slot++; mkdirSync(join(w, "hypr/sig1"), { recursive: true });
  for (const p of [join(w, "wayland-1"), join(w, "hypr/sig1/.socket.sock")]) await new Promise<void>(done => createServer().listen(p, done));
  put(join(w, "hypr/sig1/hyprland.lock"), "123\nwayland-1\n"); symlinkSync(w, join(run, `w${n}`)); symlinkSync(join(w, "wayland-1"), join(run, `nako-waydesk-${name}-s`)); put(join(run, `nako-desk-${name}.wl`), `nako-waydesk-${name}-s\n`);
  put(join(w, "identity"), `${id} x ${n} ${seat.port} ${seat.port}\n`); put(join(w, "privacy"), `${id} shared ${"a".repeat(32)}\n`);
  put(join(desks, name, "env"), `KIND=wayland\nTARGET=${id ? "nako-private" : "nako-waydesk"}@${name}.service\n${id && `DESK_ID=${id}\n`}STREAM_PORT=${n}\nVIEWER_PORT=${seat.port}\nCDP_PORT=${seat.port}\n`);
};
await desktop("work", ID); await desktop("spare", OTHER); await desktop("old");
// One from before desktops had ids goes by its folder.
const { ino, birthtimeNs } = statSync(join(desks, "old"), { bigint: true }), OLD = `${ino}:${birthtimeNs}`;
put(join(user, ".local/share/nako-waydesk/capture"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', 0o755); put(join(user, ".local/share/nako-waydesk/privacy"), "#!/bin/sh\nexit 1\n", 0o755);
for (const u of ["private", "share"]) put(join(user, `.config/systemd/user/nako-${u}@.service`), "");
put(join(bin, "systemctl"), '#!/bin/sh\necho ActiveState=active\necho "ActiveEnterTimestamp=@1700000000"\n', 0o755);
const own = join(user, ".local/share/nako/skydive"); for (const n of ["grim", "wtype", "codex", "node"]) put(join(own, n), "#!/bin/sh\nexit 1\n", 0o755);
put(join(own, "hyprctl"), "#!/bin/sh\necho '[{\"width\":1600,\"height\":1000,\"focused\":true}]'\n", 0o755);
put(join(own, "freefall-text"), `#!/usr/bin/python3 -I\nimport signal, sys, os\nsignal.signal(signal.SIGINT, lambda *a: os._exit(0))\nopen(sys.argv[sys.argv.index("--trace") + 1], "w").close()\nprint("[READY] go", flush=True)\nfor l in sys.stdin:\n    if "danger" in l: print("[CONFIRM] sure?", flush=True)\n    if "crash" in l: os._exit(3)\n`, 0o755);
put(join(web, "index.html"), "x"); put(join(data, "local-token"), "made-up\n");

const config = (dive: boolean) => ({ model: { provider: "local", default: "fake", base_url: `http://127.0.0.1:${model.port}/v1`, api_key: "made-up" }, desktops: { root: desks }, modules: { desktops: { enabled: true }, skydive: { enabled: dive } } });
for (const home of Object.values(homes)) { const db = await openDatabase(join(home, "state.db")); await new ConfigStore(new SessionStore(db)).set(config(true)); await db.close(); }
const key = new Uint8Array([1, 2, 3]), logins = new Store(join(data, "portal.db")); logins.addCredential(key, new Uint8Array([4]), 0, "test"); const cookie = `portal=${logins.startLogin(key)}`; logins.close();
const ann = (path: string) => {
  const d = new Database(path), id = new Uint8Array([9]); d.run("pragma busy_timeout=10000");
  d.run("insert into members(profile, name, role, status) values('ann', 'Ann', 'user', 'active')"); d.run("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, 'ann')", [id]);
  d.run("insert into logins(token_hash, credential_id, created_at, expires_at) values(?, ?, 1, ?)", [new Bun.CryptoHasher("sha256").update("login-ann").digest("hex"), id, Date.now() / 1000 + 9999]); d.close();
};
ann(join(data, "portal.db"));
const ports = { TypeScript: free(), Blood: free() }, origin = `http://127.0.0.1:${ports.TypeScript}`, env = { PATH: `${bin}:/usr/bin:/bin`, HOME: user, TMPDIR: top, XDG_RUNTIME_DIR: run, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", CODEX_HOME: join(top, "pretend-codex") };
writeFileSync(join(top, "server.json"), JSON.stringify({ data, home: homes.TypeScript, web_root: web, origin, port: ports.TypeScript }));
const all: Bun.Subprocess[] = [], start = (name: string, command: string[], more: object) => { const log = openSync(join(top, `${name}.log`), "a"); all.push(Bun.spawn(command, { cwd: top, env: { ...env, ...more } as Record<string, string>, stdout: log, stderr: log })); };
const api = async (side: Side, path: string, body?: object, login?: string) => {
  const headers: Record<string, string> = login !== undefined ? { cookie: login, origin: `http://127.0.0.1:${ports[side]}` } : side === "Blood" ? { authorization: "Bearer made-up" } : { cookie, origin };
  const r = await fetch(`http://127.0.0.1:${ports[side]}/api${path}`, { method: body ? "POST" : "GET", headers: { ...headers, "content-type": "application/json" }, body: body && JSON.stringify(body) }), said = await r.text();
  let v: any = said; try { v = JSON.parse(said); } catch { /* plain words */ } return { status: r.status, v };
};
const db = {} as Record<Side, Database>;
const both = (sql: string, ...args: any[]) => { for (const s of SIDES) db[s].run(sql, args); };
const chat = (id: string, chatId: string, account = "default", more: { ended?: number; hidden?: number; archived?: number; started?: number } = {}) => both(
  "insert into sessions(id, source, user_id, chat_id, chat_type, title, started_at, last_activity_at, account_id, profile_name, ended_at, end_reason, hidden, archived) values(?, 'portal', ?, ?, 'dm', 'Dive', ?, 1, ?, 'default', ?, ?, ?, ?)",
  id, account === "default" ? "owner" : "member", chatId, more.started ?? 1, account, more.ended ?? null, more.ended ? "handoff" : null, more.hidden ?? 0, more.archived ?? 0);
const view = (side: Side, name: string, body: object, login?: string) => api(side, `/desktops/${name}/view`, body, login);
const open = async (side: Side, name: string, id: string) => (await view(side, name, { action: "open", instance: id }));
const say = (side: Side, name: string, ticket: string, skydive?: object) => view(side, name, { action: "input", ticket, events: [], ...(skydive && { skydive }) });
/** Asks both servers the same and shows both answers. */
const ask = async (what: string, f: (side: Side) => Promise<unknown>, want?: (got: any) => boolean) => {
  const got = {} as Record<Side, any>; for (const s of SIDES) got[s] = await f(s);
  if (raw) { console.log(`\n${what}`); for (const s of SIDES) console.log(`  ${s.padEnd(10)}`, JSON.stringify(got[s])); return got; }
  // Each server counts changes to a chat its own way, and clients only look for a new number.
  const plain = (v: any) => JSON.stringify(v, (k, x) => k === "chatSeq" ? typeof x : x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x);
  if (SIDES.some(s => JSON.stringify(got[s])?.includes("viewer expired")) && !what.includes("ticket")) want = () => false;
  check(what, plain(got.TypeScript) === plain(got.Blood) && (!want || want(got.Blood)), got); return got;
};
try {
  start("portal", [process.execPath, join(checkout, "portal/server/serve.ts"), join(top, "server.json")], { NAKO_BUN_HOME: homes.TypeScript }); await until(async () => (await fetch(`${origin}/build`)).ok);
  start("gateway", [process.execPath, join(checkout, "agent/bin/nako-bun.ts"), "serve", "--port", String(free()), "--no-cron", "--no-doc-sync", "--no-discord", "--no-slack", "--no-mcp", "--portal-dir", data], { NAKO_BUN_HOME: homes.TypeScript });
  start("blood", [binary], { NAKO_BLOOD_PORT: String(ports.Blood), NAKO_BLOOD_DB: join(homes.Blood, "state.db"), NAKO_BLOOD_PORTAL_DB: join(top, "blood-portal.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_PROVIDER_PROXY: `http://127.0.0.1:${model.port}` });
  if (!await until(async () => (await api("Blood", "/me")).status === 200 && (await api("TypeScript", "/desktops")).status === 200, 40_000)) throw new Error("the servers didn't start");
  const t = {} as Record<Side, string>;
  // A viewer nobody hears from is closed after a few seconds.
  const keep = setInterval(() => { for (const s of SIDES) if (t[s]) void say(s, "work", t[s]).catch(() => {}); }, 2000); all.push({ kill: () => clearInterval(keep), exited: Promise.resolve(0) } as any);
  for (const s of SIDES) { db[s] = new Database(join(homes[s], "state.db")); db[s].run("pragma busy_timeout=10000"); }
  ann(join(top, "blood-portal.db")); both("insert or replace into kv(key, value) values('portal:role:ann', 'user')");
  const dive = (r: { status: number; v: any }) => r.status === 200 ? r.v.skydive ?? "no skydive" : r;
  const later = async (side: Side, name = "work", x?: object) => { await say(side, name, t[side], x); await Bun.sleep(300); return dive(await say(side, name, t[side])); };
  await ask("a desktop that never had a Dive", async s => { const r = await open(s, "work", ID); t[s] = r.v.ticket; return [dive(r), await later(s)]; });
  chat("anns", chatOf("work", ID), "ann"); chat("other-desk", chatOf("work", OTHER));
  await ask("chats of another account and another desktop don't count", s => later(s));
  chat("dive-1", chatOf("work", ID)); await ask("its chat shows while the viewer is open", s => later(s));
  await ask("the first answer after opening again", async s => { await view(s, "work", { action: "close", ticket: t[s] }); const r = await open(s, "work", ID); t[s] = r.v.ticket; return dive(r); });
  await ask("stop with nothing running", async s => dive(await say(s, "work", t[s], { kind: "stop" })));
  await ask("cancel with nothing running", async s => dive(await say(s, "work", t[s], { kind: "cancel_task" })));
  await ask("sound with nothing running", async s => dive(await say(s, "work", t[s], { kind: "audio", pcm: "" })));
  await ask("the other desktop doesn't name it", async s => { const r = await open(s, "spare", OTHER); return dive(r); });
  await ask("a wrong ticket", s => say(s, "work", crypto.randomUUID())); await ask("this ticket on the other desktop", s => say(s, "spare", t[s]));
  await ask("no login", s => view(s, "work", { action: "open", instance: ID }, "")); await ask("another instance", s => view(s, "work", { action: "open", instance: OTHER }));
  await ask("a Dive that ran and stopped", async s => {
    const began = dive(await say(s, "work", t[s], { kind: "direct", text: "open settings" })); await until(async () => dive(await say(s, "work", t[s])).session); await Bun.sleep(1500);
    const stopped = dive(await say(s, "work", t[s], { kind: "stop" })); await Bun.sleep(500); return [began.active, stopped, dive(await say(s, "work", t[s]))]; });
  await ask("opened again after it", async s => { await view(s, "work", { action: "close", ticket: t[s] }); await Bun.sleep(500); const r = await open(s, "work", ID); t[s] = r.v.ticket; return dive(r); });
  for (const [what, text] of [["a Dive that needed a confirmation", "danger"], ["a Dive whose program died", "crash"]] as const) {
    await ask(what, async s => { await say(s, "work", t[s], { kind: "direct", text }); await until(async () => dive(await say(s, "work", t[s])).active === false); await Bun.sleep(500); return dive(await say(s, "work", t[s])); });
    await ask(`${what}, then stopped`, async s => { await say(s, "work", t[s], { kind: "stop" }); return dive(await say(s, "work", t[s])); });
  }
  both("update sessions set hidden=1, archived=1 where id='dive-1'"); await ask("the chat was hidden and archived", s => later(s)); both("update sessions set hidden=0, archived=0 where id='dive-1'");
  const ann1 = "portal=login-ann", refused = (rs: any) => rs.every((r: any) => r.status >= 400 && !JSON.stringify(r).includes("dive-1"));
  await ask("a signed-in member is there", async s => (await api(s, "/me", undefined, ann1)).status, v => v === 200);
  await ask("a member asks for the owner's desktop, also with the owner's ticket", async s => [await view(s, "work", { action: "open", instance: ID }, ann1), await view(s, "work", { action: "input", ticket: t[s], events: [] }, ann1)], refused);
  chat("dive-old", chatOf("old", OLD)); await ask("a desktop without an id of its own names its chat at once", async s => { await api(s, "/desktops"); const r = await open(s, "old", OLD); return dive(r); }, v => v.session === "dive-old");
  // Each server names the new thread itself.
  const live = (s: Side) => (db[s].query("select id from sessions where chat_id=? and account_id='default' and ended_at is null").get(chatOf("work", ID)) as any)?.id;
  // What a switch to another model leaves behind. The next message moves the chat, but only while Nako leads.
  both("insert or replace into kv(key, value) values('handoff_from:dive-1', ?)", JSON.stringify({ provider: "local", model: "fake" }));
  await ask("the chat moved to a fresh thread", async s => {
    const sent = (await say(s, "work", t[s], { kind: "nako", text: "go on" })).status;
    const moved = !!await until(() => live(s) && live(s) !== "dive-1", 20_000); await Bun.sleep(1500); await say(s, "work", t[s], { kind: "stop" });
    const got = await later(s); return { sent, moved, got: { ...got, session: got.session === live(s) ? "the new thread" : got.session } }; }, v => v.moved && v.got.session === "the new thread");
  // The TypeScript remembers the id until it restarts. Blood reads the database each time.
  await ask("the chat was deleted: only the TypeScript still names it", async s => { const id = live(s), r = await api(s, `/sessions/${id}/delete`, {}), got = await later(s); return { status: r.status, gone: !live(s), active: got.active, asExpected: got.session === (s === "TypeScript" ? id : undefined) }; }, v => v.gone && v.asExpected);
  both("insert or replace into kv(key, value) values('config:default', ?)", JSON.stringify(config(false))); await Bun.sleep(6000); await ask("Dive turned off in settings", s => later(s));
} catch (e) { bad++; console.log("WRONG it stopped:", String(e), ["portal", "gateway", "blood"].map(n => { try { return `-- ${n}\n${readFileSync(join(top, `${n}.log`), "utf8").slice(-1500)}`; } catch { return n; } }).join("\n")); }
finally {
  if (raw) for (const n of ["gateway", "blood"]) console.log(`-- ${n}\n${readFileSync(join(top, `${n}.log`), "utf8").slice(-700)}`);
  for (const p of all) p.kill("SIGTERM"); await Promise.race([Promise.all(all.map(p => p.exited)), Bun.sleep(8000)]); for (const p of all) p.kill("SIGKILL"); rmSync(top, { recursive: true, force: true });
}
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
