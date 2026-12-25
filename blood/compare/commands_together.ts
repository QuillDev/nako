/**
 * The TypeScript's `nako` commands writing while a server writes the same made-up home: the database under a Blood server that runs turns,
 * and cron/jobs.json under Blood's scheduler and then under the TypeScript's own.
 *
 * Run from blood/: bun compare/commands_together.ts <server binary> <TypeScript checkout>
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const [binary, checkout] = process.argv.slice(2).map(p => resolve(p)) as [string, string];
const { CronScheduler } = await import(join(checkout, "portal/server/gateway/cron/scheduler.ts"));
const top = mkdtempSync(join(tmpdir(), "nct-")), JOBS = 120, all: Bun.Subprocess[] = [];
const until = async <T>(f: () => T | Promise<T>, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { try { const v = await f(); if (v) return v; } catch { /* not yet */ } } return undefined; };
const free = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };
let bad = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1500)); };
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response([{ delta: { content: "noted" } }, { delta: {}, finish_reason: "stop" }].map(c => `data: ${JSON.stringify({ choices: [{ index: 0, ...c }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }) });
const env = { PATH: "/usr/bin:/bin", HOME: top, TMPDIR: top, TZ: "UTC" };
const start = (name: string, command: string[], more: object) => { const log = openSync(join(top, `${name}.log`), "a"), p = Bun.spawn(command, { cwd: top, env: { ...env, ...more } as Record<string, string>, stdout: log, stderr: log }); all.push(p); return p; };
const blood = (home: string, port: number) => start("blood", [binary], { NAKO_BLOOD_BACKGROUND: "1", NAKO_BLOOD_CRON: "1", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: join(home, "state.db"), NAKO_BLOOD_TOKEN: "made-up", NAKO_BLOOD_MODEL_URL: `http://127.0.0.1:${model.port}/v1`, NAKO_BLOOD_MODEL: "fake" });
const stop = async (p: Bun.Subprocess) => { p.kill("SIGTERM"); await Promise.race([p.exited, Bun.sleep(10_000)]); p.kill("SIGKILL"); await p.exited; };

/** Pauses and resumes one job without a break, with the command's own code, while the scheduler saves how many others went. */
const race = async (name: string, home: string, run: () => Bun.Subprocess) => {
  mkdirSync(join(home, "cron"), { recursive: true }); mkdirSync(join(home, "scripts"), { recursive: true }); const ran = join(top, `${name}-ran`), path = join(home, "cron/jobs.json");
  writeFileSync(join(home, "scripts/one.sh"), `echo x >> ${ran}\n`);
  const every = { kind: "interval", minutes: 100_000 }, later = "2099-01-01T00:00:00.000Z", soon = new Date(Date.now() + 12_000).toISOString();
  const file = { jobs: [{ id: "mine", name: "mine", prompt: "x", schedule: every, enabled: true, next_run_at: later }, ...Array.from({ length: JOBS }, (_, i) => ({ id: `j${i}`, name: `j${i}`, script: "one.sh", no_agent: true, deliver: "local", schedule: every, enabled: true, next_run_at: soon }))] };
  writeFileSync(path, JSON.stringify(file)); const p = run();
  const scheduler = new CronScheduler({ rootHome: home, run: () => Promise.resolve({ text: "", ok: true }) });
  if (!await until(() => existsSync(ran), 60_000)) throw new Error(`${name} ran no job`);
  const count = () => readFileSync(ran, "utf8").split("\n").length - 1; let tries = 0, undone = 0, broken = 0;
  for (const end = Date.now() + 90_000; Date.now() < end && count() < JOBS; tries++) {
    const on = tries % 2 === 1; try { scheduler.setJobEnabled("mine", on); await Bun.sleep(3); if (scheduler.findJob("mine")?.enabled !== on) undone++; } catch { broken++; }
  }
  await Bun.sleep(1500); const saved = JSON.parse(readFileSync(path, "utf8")).jobs as any[], lost = saved.filter(j => j.id !== "mine" && !j.last_run_at).length; await stop(p);
  console.log(`      ${name}: ${count()} jobs ran during ${tries} pauses and resumes. ${undone} pauses or resumes undone, ${lost} job results lost, ${broken} failed reads`);
  check(`${name}: jobs.json is still whole`, saved.length === JOBS + 1, saved.length); return { undone, lost, broken };
};
try {
  const home = join(top, "home"), port = free(), db = join(home, "state.db"); mkdirSync(home); blood(home, port);
  const api = async (path: string, body?: object | FormData) => { const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer made-up", ...(body && !(body instanceof FormData) && { "content-type": "application/json" }) }, body: body instanceof FormData ? body : body && JSON.stringify(body) }); return { status: r.status, v: await r.json().catch(() => null) as any }; };
  if (!await until(async () => (await api("/me")).status === 200)) throw new Error("Blood didn't start");
  const say = (path: string, text: string) => { const f = new FormData(); f.set("text", text); return api(path, f); };
  const nako = async (args: string[], stdin = "") => { const p = Bun.spawn([process.execPath, join(checkout, "agent/bin/nako-bun.ts"), ...args], { cwd: top, env: { ...env, NAKO_BUN_HOME: home }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" }); const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { args, code, out, err }; };
  const ids: string[] = []; for (let i = 0; i < 4; i++) ids.push((await say("/sessions", `chat ${i}`)).v.session);
  await nako(["status"]); let going = true, turns = 0; const refused: unknown[] = [], waits: number[] = [];
  const talk = ids.map(async (id, n) => { while (going) { const at = Date.now(), r = await say(`/sessions/${id}/messages`, `said ${n} ${turns++}`); waits.push(Date.now() - at); if (r.status !== 200) refused.push(r); await Bun.sleep(40); } });
  // Blood saves the same settings row the commands change.
  const flip = (async () => { let on = false; while (going) { on = !on; const r = await api("/modules/desktops", { enabled: on }); if (r.status !== 200) refused.push(r); const now = (await nako(["config", "get", "modules.desktops.enabled"])).out.trim(); if (now !== String(on)) refused.push(["Blood's setting was undone", on, now]); } })();
  const done: Awaited<ReturnType<typeof nako>>[] = [], users = Array.from({ length: 12 }, (_, i) => `U${i}AA`);
  await Promise.all([
    (async () => { for (let i = 0; i < 12; i++) done.push(await nako(["sessions", "rename", ids[0]!, `name ${i}`])); })(),
    // One at a time: two of these commands at once lose names even with no server running, because each reads the list and then saves it whole.
    (async () => { for (const u of users) done.push(await nako(["access", "add", "slack-users", u])); })(),
    (async () => { for (let i = 0; i < 12; i++) { done.push(await nako(["config", "set", "terminal.cwd", `/made-up/${i}`])); const got = await nako(["config", "get", "terminal.cwd"]); done.push({ ...got, code: got.out.trim() === `/made-up/${i}` ? got.code : 99 }); } })(),
    (async () => { for (let i = 0; i < 12; i++) done.push(await nako(["secret", "set", `KEY_${i}`], "made-up\n")); })(),
  ]);
  going = false; await Promise.all([...talk, flip]); await Bun.sleep(2500);
  check(`${done.length} commands beside running turns all worked and kept their change`, done.every(r => r.code === 0), done.filter(r => r.code !== 0)); check("Blood refused nothing, and no change of its was undone", refused.length === 0, refused);
  const d = new Database(db, { readonly: true }), sent = (d.query("select count(*) n from messages where role='user' and content like 'said %'").get() as any).n, listed = await nako(["access"]);
  check(`all ${turns} messages sent meanwhile are saved`, sent === turns, [sent, turns]); check("everyone added to the list is on it", users.every(u => listed.out.includes(u)), listed.out);
  check("the last name stands", (await api(`/sessions/${ids[0]}`)).v.title === "name 11"); check("the database is sound", (d.query("pragma quick_check").get() as any).quick_check === "ok"); d.close();
  check("Blood logged no database trouble", !/locked|busy|database failed/i.test(readFileSync(join(top, "blood.log"), "utf8")), readFileSync(join(top, "blood.log"), "utf8").slice(-1500));
  waits.sort((a, b) => a - b); console.log(`      sending a message took ${waits[waits.length >> 1]} ms at the middle and ${waits.at(-1)} ms at most`); await stop(all[0]!);

  // Blood holds back what was due before background work first ran on a home, so its first start comes earlier.
  const cb = join(top, "cron-blood"); mkdirSync(cb); const p1 = free(); const first = blood(cb, p1); await until(async () => (await fetch(`http://127.0.0.1:${p1}/api/me`, { headers: { authorization: "Bearer made-up" } })).ok); await Bun.sleep(1500); await stop(first);
  await race("Blood", cb, () => blood(cb, free()));
  const ct = join(top, "cron-ts"); mkdirSync(ct);
  await race("TypeScript", ct, () => start("gateway", [process.execPath, join(checkout, "agent/bin/nako-bun.ts"), "serve", "--port", String(free()), "--no-portal", "--no-doc-sync", "--no-discord", "--no-slack", "--no-mcp"], { NAKO_BUN_HOME: ct }));
} catch (e) { bad++; console.log("WRONG it stopped:", String(e), ["blood", "gateway"].map(n => { try { return `-- ${n}\n${readFileSync(join(top, `${n}.log`), "utf8").slice(-1500)}`; } catch { return n; } }).join("\n")); }
finally { for (const p of all) p.kill("SIGKILL"); await Promise.all(all.map(p => p.exited)); model.stop(true); rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
