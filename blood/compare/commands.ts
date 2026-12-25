/**
 * Runs every `nako` command of the TypeScript beside a Blood server that does the background work, on one made-up home: what each answers,
 * and which files, tables and settings it changes. Slack, the model, systemctl, the desktops and the documents are pretend.
 *
 * Run from blood/: bun compare/commands.ts <server binary> <TypeScript checkout> [--raw]
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
const raw = process.argv.includes("--raw"), [binary, checkout] = process.argv.slice(2).filter(a => a !== "--raw").map(p => resolve(p)) as [string, string];
const top = mkdtempSync(join(tmpdir(), "ncl-")), home = join(top, "home"), user = join(top, "user"), run = join(top, "run"), bin = join(top, "bin"), docs = join(top, "docs"), desks = join(user, "desks"), db = join(home, "state.db");
const put = (path: string, text: string, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, text, { mode }); };
const until = async <T>(f: () => T | Promise<T>, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { try { const v = await f(); if (v) return v; } catch { /* not yet */ } } return undefined; };
const free = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };
let bad = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1800)); };
for (const dir of [home, join(home, "nako-portal"), user, run, bin, docs, desks]) mkdirSync(dir, { recursive: true, mode: 0o700 });

const slack: string[] = [], asked: string[] = [];
const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async req => {
  const path = new URL(req.url).pathname, body = await req.text();
  if (path.startsWith("/slack/")) {
    const method = path.slice(7); slack.push(method);
    if (method === "file") return new Response("made-up file");
    return Response.json({ ok: true, ts: "1700000000.000100", channel: "C1", team_id: "T1", user_id: "UBOT", bot_id: "BBOT", messages: [], channels: [], members: [], response_metadata: {},
      file: { id: "F1", name: "a.txt", url_private_download: "https://files.slack.com/file", url_private: "https://files.slack.com/file", size: 12, mimetype: "text/plain" } });
  }
  asked.push(body);
  return new Response([{ delta: { content: "job done" } }, { delta: {}, finish_reason: "stop" }].map(c => `data: ${JSON.stringify({ choices: [{ index: 0, ...c }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
} });
// The command names Slack's own address, so its requests are turned to the pretend one.
put(join(top, "slack.ts"), `const real = globalThis.fetch; globalThis.fetch = ((u: any, o: any) => { const at = new URL(typeof u === "string" ? u : u.url ?? String(u)); if (at.hostname.endsWith("slack.com")) return real("http://127.0.0.1:${fake.port}/slack/" + at.pathname.split("/").pop(), o); return real(u, o); }) as any;`);
put(join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> ${top}/systemctl.log\necho ActiveState=active\necho "ActiveEnterTimestamp=@1700000000"\n`, 0o755);
put(join(desks, "work/env"), "KIND=wayland\nTARGET=pretend@work.service\nDESK_ID=11111111-1111-4111-8111-111111111111\nSTREAM_PORT=7\nVIEWER_PORT=8\nCDP_PORT=9\n");
put(join(home, "cron/jobs.json"), JSON.stringify({ jobs: [{ id: "job1", name: "made up", prompt: "say it", schedule: { kind: "interval", minutes: 100_000 }, enabled: true, state: "scheduled", next_run_at: "2099-01-01T00:00:00.000Z" }], kept: 1 }, null, 2));
put(join(home, "dive-calls/2026-01-01.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", kind: "started", data: {} })}\n${JSON.stringify({ at: "2026-01-01T00:00:05.000Z", kind: "closed", data: { reason: "made-up end" } })}\n`);
put(join(home, ".env"), "SLACK_BOT_TOKEN=made-up-bot\nSLACK_APP_TOKEN=made-up-app\n");

const port = free(), env = { PATH: `${bin}:/usr/bin:/bin`, HOME: user, TMPDIR: top, XDG_RUNTIME_DIR: run, TZ: "UTC", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", NAKO_DOC_STORE: docs };
const proxy = `http://127.0.0.1:${fake.port}`;
const blood = Bun.spawn([binary], { cwd: top, stdout: "ignore", stderr: openSync(join(top, "blood.log"), "a"), env: { ...env, NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_LOCAL_PORT: String(free()), NAKO_BLOOD_DB: db, NAKO_BLOOD_PORTAL_DB: join(home, "nako-portal/portal.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_MODEL_URL: `${proxy}/v1`, NAKO_BLOOD_MODEL: "fake", NAKO_BLOOD_PROVIDER_PROXY: proxy } });
const api = async (path: string, body?: object) => { const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer made-up", "content-type": "application/json" }, body: body && JSON.stringify(body) }); return { status: r.status, v: await r.json().catch(() => null) as any }; };
const nako = async (args: string[], stdin = "") => {
  const p = Bun.spawn([process.execPath, "--preload", join(top, "slack.ts"), join(checkout, "agent/bin/nako-bun.ts"), ...args], { cwd: top, env: { ...env, NAKO_BUN_HOME: home }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const late = setTimeout(() => p.kill("SIGKILL"), 60_000), [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); clearTimeout(late); return { code, out, err };
};

const files = () => { const all: Record<string, string> = {}; const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.isFile() && !/-(wal|shm)$|\.log$/.test(p)) try { all[relative(top, p)] = /\.db$|sqlite$/.test(p) ? "database" : createHash("sha256").update(readFileSync(p)).digest("hex"); } catch { /* gone */ } } }; for (const d of [home, docs, desks]) walk(d); return all; };
const read = <T>(f: (d: Database) => T): T => { const d = new Database(db, { readonly: true }); try { d.run("pragma busy_timeout=10000"); return f(d); } finally { d.close(); } };
const schema = () => read(d => (d.query("select type, name, sql from sqlite_master order by type, name").all() as any[]).map(r => `${r.type} ${r.name} ${r.sql}`));
const keys = () => read(d => Object.fromEntries((d.query("select key, value from kv").all() as any[]).map(r => [r.key, r.value])));
const changed = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]).sort();
const diff = (a: string[], b: string[]) => [...b.filter(x => !a.includes(x)).map(x => `+ ${x}`), ...a.filter(x => !b.includes(x)).map(x => `- ${x}`)];

try {
  if (!await until(async () => (await api("/me")).status === 200)) throw new Error("Blood didn't start");
  await api("/modules/desktops", { enabled: true });
  const form = new FormData(); form.set("text", "find the purple crate");
  const chat = (await (await fetch(`http://127.0.0.1:${port}/api/sessions`, { method: "POST", headers: { authorization: "Bearer made-up" }, body: form })).json() as any).session as string;
  await until(() => asked.length > 0); await Bun.sleep(1500);
  const first = { schema: schema(), keys: keys(), files: files() };
  const report = async (args: string[], stdin = "") => {
    const before = { schema: schema(), keys: keys(), files: files() }, calls = slack.length, r = await nako(args, stdin), after = { schema: schema(), keys: keys(), files: files() };
    const did = { schema: diff(before.schema, after.schema), keys: changed(before.keys, after.keys), files: changed(before.files, after.files), slack: slack.slice(calls), up: (await api("/me")).status === 200 };
    if (raw) console.log(`\n$ nako ${args.join(" ")}\n  exit ${r.code}  changed ${JSON.stringify(did)}\n${(r.out + r.err).slice(0, 1200).replace(/^/gm, "  | ")}`);
    return { ...r, ...did };
  };
  type Got = Awaited<ReturnType<typeof report>>;
  const ask = async (args: string[], ok: (r: Got) => unknown, stdin = "") => { const r = await report(args, stdin); check(`nako ${args.join(" ")}`, !!(await ok(r)) && r.up, r); return r; };
  const fine = (words: string) => (r: Got) => r.code === 0 && r.out.includes(words);

  const start = await report(["status"]); check("the first command on Blood's home answers", start.code === 0 && start.out.includes("open sessions"), start);
  console.log("first command changed:", JSON.stringify({ schema: start.schema.map(s => s.slice(0, 160)), keys: start.keys, files: start.files }));
  await ask(["auth"], fine("SLACK_BOT_TOKEN")); await ask(["--profile", "default", "status"], fine("home"));
  await ask(["sessions", "list"], fine(chat)); await ask(["sessions", "search", "purple"], fine("purple"));
  await ask(["sessions", "rename", chat, "Crates"], async r => r.code === 0 && (await api(`/sessions/${chat}`)).v.title === "Crates");
  await ask(["sessions", "archive", chat], r => r.code === 0 && read(d => (d.query("select archived from sessions where id=?").get(chat) as any).archived) === 1);
  await ask(["sessions", "unarchive", chat], r => r.code === 0 && read(d => (d.query("select archived from sessions where id=?").get(chat) as any).archived) === 0);
  // Blood's own turn is there, and so is one with a tool call as the TypeScript saves it.
  await ask(["trace"], fine(chat));
  { const d = new Database(db); d.run("pragma busy_timeout=10000"); d.run("insert into turn_traces(session_id, profile, source, started_at, duration_ms, outcome, rounds) values(?, 'default', 'portal', ?, 1200, 'success', 1)", [chat, Date.now() / 1000]);
    d.run("insert into turn_spans(turn_id, seq, round, name, start_ms, duration_ms, attrs) values((select max(id) from turn_traces), 0, 1, 'tool terminal', 0, 900, '{}')"); d.close(); }
  const turn = (await ask(["trace", "list"], fine(chat))).out.split("\n")[1]?.split(" ")[0] ?? "";
  for (const args of [["trace", "show", turn], ["trace", "summary"], ["trace", "report"], ["trace", "calls"], ["trace", "calls", "--group", "--json"]]) await ask(args, r => r.code === 0 && !r.out.includes("no traced"));
  await ask(["secret", "set", "MADE_UP", "--note", "for a test"], fine("stored MADE_UP"), "s3cret-value\n");
  await ask(["secret", "list"], fine("MADE_UP")); await ask(["secret", "get", "MADE_UP"], r => r.out === "s3cret-value\n");
  await ask(["secret", "run", "MADE_UP", "--", "sh", "-c", "test \"$MADE_UP\" = s3cret-value && echo same && exit 7"], r => r.code === 7 && r.out === "same\n");
  const listed = await api("/secrets"); check("Blood lists the secret the command stored", JSON.stringify(listed.v).includes("MADE_UP"), listed);
  await ask(["secret", "remove", "MADE_UP"], fine("removed"));
  await ask(["config", "show"], fine("desktops")); await ask(["config", "set", "terminal.cwd", top], fine('"ok":true')); await ask(["config", "get", "terminal.cwd"], fine(top)); await ask(["config", "unset", "terminal.cwd"], fine('"removed":true'));
  await ask(["config", "set", "desktops.root", desks], fine('"ok":true'));
  await ask(["access"], fine("slack-users")); await ask(["access", "add", "slack-users", "U123"], fine("U123")); await ask(["access", "remove", "slack-users", "U123"], fine('"ok":true'));
  await ask(["desktop", "list"], fine("work"));
  const seen = await api("/desktops"); check("Blood lists the same desktop after the command changed the folder", JSON.stringify(seen.v).includes('"work"'), seen);
  await ask(["desktop", "stop", "work"], r => r.code === 0); await ask(["desktop", "setup", "--no-test"], r => r.out.length > 0);
  await ask(["dive"], fine("made-up end")); await ask(["dive", "show"], fine("made-up end"));
  await ask(["cron", "list"], fine("job1")); await ask(["cron", "pause", "job1"], r => r.code === 0 && JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs[0].state === "paused");
  await ask(["cron", "resume", "job1"], r => r.code === 0 && JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs[0].state === "scheduled");
  await ask(["config", "set", "model"], fine('"ok":true'), JSON.stringify({ provider: "local", default: "fake", base_url: `${proxy}/v1`, api_key: "made-up" }));
  await ask(["cron", "run", "job1"], fine("job done"));
  await ask(["docs", "status"], fine("initialized")); const sync = await report(["docs", "sync"]); check("nako docs sync without a login leaves no lock", !existsSync(join(docs, "sync.lock.active")), sync); console.log("docs sync said:", sync.code, (sync.out + sync.err).slice(0, 300).replaceAll("\n", " "));
  await ask(["slack", "post", "C1"], r => r.code === 0 && r.slack.includes("chat.postMessage"), "hello"); await ask(["slack", "edit", "C1", "1700000000.000100"], r => r.code === 0 && r.slack.includes("chat.update"), "bye");
  await ask(["slack", "delete", "C1", "1700000000.000100"], r => r.code === 0 && r.slack.includes("chat.delete")); await ask(["slack", "download", "F1", "--dir", top], fine('"ok":true')); await ask(["slack", "backfill", "--dry-run", "--channel", "C1", "--pace", "0"], fine('"dry_run":true'));
  await ask(["desktop", "purge", "work"], async r => r.code === 0 && !existsSync(join(desks, "work/env")) && !JSON.stringify((await api("/desktops")).v).includes('"work"'));
  const hand = await report(["handoff"]); check("nako handoff finds no TypeScript gateway and changes nothing", hand.code === 1 && hand.files.length === 0 && hand.up, hand);
  const p = Bun.spawn([process.execPath, join(checkout, "agent/bin/nako-bun.ts"), "serve", "--port", String(free()), "--no-portal", "--no-cron", "--no-doc-sync", "--no-discord", "--no-slack", "--no-mcp"], { cwd: top, env: { ...env, NAKO_BUN_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const late = setTimeout(() => p.kill("SIGKILL"), 25_000), said = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); clearTimeout(late);
  check("nako serve refuses beside Blood", said[2] !== 0 && said.join("").includes("already owns this home") && (await api("/me")).status === 200, said); if (raw) console.log(said);
  const last = { schema: schema(), keys: keys(), files: files() };
  console.log("\nafter everything:", JSON.stringify({ schema: diff(first.schema, last.schema).map(s => s.slice(0, 200)), keys: changed(first.keys, last.keys), files: changed(first.files, last.files) }));
  blood.kill("SIGTERM"); await blood.exited;
  const again = Bun.spawn([binary], { cwd: top, stdout: "ignore", stderr: openSync(join(top, "again.log"), "a"), env: { ...env, NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: db, NAKO_BLOOD_PORTAL_DB: join(home, "nako-portal/portal.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_MODEL_URL: `${proxy}/v1`, NAKO_BLOOD_MODEL: "fake", NAKO_BLOOD_PROVIDER_PROXY: proxy } });
  check("Blood starts again on the home the commands used, and the database is sound", !!await until(async () => (await api(`/sessions/${chat}`)).v.title === "Crates") && read(d => (d.query("pragma quick_check").get() as any).quick_check) === "ok", readFileSync(join(top, "again.log"), "utf8").slice(-1500)); again.kill("SIGTERM"); await again.exited;
} catch (e) { bad++; console.log("WRONG it stopped:", String(e)); }
finally { if (bad || raw) console.log("-- blood\n" + readFileSync(join(top, "blood.log"), "utf8").slice(-2500)); blood.kill("SIGKILL"); await blood.exited; fake.stop(true); rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
