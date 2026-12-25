/**
 * Replays made-up `cronjob_manage` calls through the TypeScript and Blood tools and compares every answer and the saved jobs file.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/. The second argument is an empty directory for a made-up home:
 *   TZ=UTC bun compare_access/cron_tool.ts /tmp/cron-tool.jsonl /tmp/cron-home 3000 && TZ=UTC blood run --release nako_compare_access.main -- /tmp/cron-tool.jsonl
 *
 * Every job is invented. `run` is left out, because the Blood server refuses it. One-off dates are ISO only, the only form Blood reads.
 */
import "../compare/offline.ts";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "./checkout.ts";
const { ToolRegistry } = await load("agent/src/tools/registry.ts");
const { createCronTools } = await load("portal/server/gateway/tools/cron.ts");

let seed = Number(process.argv[5] ?? 61);
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const [file, home] = [process.argv[2]!, process.argv[3]!];
mkdirSync(join(home, "cron"), { recursive: true });
const jobsPath = join(home, "cron/jobs.json");
/** New ids and the store's own clock differ on every run. Blood words a bad zone with a capital, and drops an emoji that a 40-unit name cuts in half. */
const steady = (s: string) => s.replace('"error":"invalid time zone', '"error":"Invalid time zone').replace(/\\ud83d(?=")/g, "").replace(/"(id|created|removed)":"[0-9a-f]{12}"/g, '"$1":"NEW"').replace(/"updated_at":"[^"]*"/, '"updated_at":"NOW"');
const SCHEDULES = ["every 15m", "15 min", "EVERY  2 Hours", "1d", "every 48h", "90m", "0m", "every15m", "every 5", " 30m ", "0 17 * * 1-5", "*/7 3 * feb mon", "0 0 30 2 *", "61 * * * *", "a b c d e", "@daily",
  "2026-12-25T10:00:00", "2026-12-25T10:00:00Z", "2026-12-25", "2026-12-25T10:00-08:00", "2020-01-01T00:00:00Z", "2026-13-40", "whenever", "", "1.5h", "0 9 * * *", "100000d"];
const ZONES = ["America/Los_Angeles", "UTC", "Asia/Kolkata", "", "Mars/Base", "Australia/Lord_Howe"];
const PRESETS = ["p1", "Daily coding", "daily CODING", " p2 ", "Twin", "nope", "p3"];
const TEXTS = ["ping", "", "é “q” 😀", "x".repeat(39) + "😀😀", "post the standup notes to the team every morning please"];
const DELIVER = ["origin", "slack", "slack:C1,portal", ""];
const job = (id: string): any => ({
  id, ...(chance(.9) && { name: pick(["watch", "standup", "ünï"]) }), ...(chance(.9) && { prompt: "watch" }),
  schedule: pick<any>([{ kind: "interval", minutes: 15, display: "every 15m" }, { kind: "cron", expr: "0 9 * * *", display: "0 9 * * *", extra: 1 }, { kind: "once", run_at: "2026-12-30T10:00:00.000+00:00", display: "once" }, { kind: "once", run_at: "2020-01-01T00:00:00Z" }]),
  enabled: chance(.8), state: pick(["scheduled", "paused"]), next_run_at: null, ...(chance(.5) && { preset: pick([null, "p1"]) }), ...(chance(.4) && { timezone: pick([null, "Asia/Kolkata", ""]) }),
  ...(chance(.5) && { repeat: { times: null, completed: 4, note: "k" } }), ...(chance(.4) && { fire_claim: { by: "other", at: 1.5 }, last_run_at: "2026-12-01T00:00:00Z", last_status: "ok" }), ...(chance(.3) && { deliver: "slack" }),
});
const args = () => {
  const a: any = { action: pick(["create", "create", "create", "edit", "edit", "edit", "pause", "resume", "remove", "list"]) };
  if (a.action !== "create" && chance(.93)) a.job_id = pick(["j1", "j2", "watch", "standup", "none", ""]);
  const want = a.action === "create" ? .85 : .3;
  if (chance(want)) a.prompt = pick(TEXTS);
  if (chance(want)) a.schedule = pick(SCHEDULES);
  if (chance(want)) a.preset = pick(PRESETS);
  if (chance(.3)) a.name = pick(TEXTS);
  if (chance(.3)) a.timezone = pick(ZONES);
  if (chance(.3)) a.deliver = pick(DELIVER);
  if (chance(.15)) a.failure_deliver = pick(DELIVER);
  if (chance(.2)) a.skills = pick([[], ["a"], ["b", "a"]]);
  if (chance(.2)) a.script = pick(["watch.sh", ""]);
  if (chance(.15)) a.monitor_script = "m.sh";
  if (chance(.25)) a.no_agent = chance(.5);
  if (chance(.15)) a.attach_to_session = chance(.5);
  if (chance(.15)) a.context_from = pick([[], ["self"]]);
  if (chance(.15)) a.enabled_toolsets = ["web"];
  if (chance(.15)) a.workdir = "/w";
  if (chance(.2)) a.repeat = pick([1, 3, 250]);
  return a;
};
const out: string[] = [], tally: Record<string, number> = {};
for (let n = Number(process.argv[4] ?? 3000); n > 0; n--) {
  const jobs = [job("j1"), ...(chance(.7) ? [job("j2")] : []), ...(chance(.1) ? [{ id: "broken", schedule: { display: "?" } }] : [])];
  const before = pick([null, JSON.stringify({ jobs, updated_at: "x", kept: { a: 1 } }), JSON.stringify({ jobs, updated_at: "x" }), JSON.stringify(jobs), JSON.stringify({ kept: 1, updated_at: "x" })]);
  const presets = chance(.1) ? [] : [{ id: "p1", name: "Daily coding" }, { id: "p2", name: "Deep work" }, { id: "p3", name: "Twin" }, { id: "p4", name: "twin" }];
  const now = Date.parse("2026-12-23T00:00:00Z") + Math.floor(rnd() * 40 * 86400_000);
  const ctx: any = pick([{ sessionId: "s1", platform: "portal", chatId: "mine" }, { sessionId: "s2", platform: "slack", chatId: "C1:7.0:guest:team:UA" }, { sessionId: "s3" }]);
  rmSync(jobsPath, { force: true });
  if (before !== null) writeFileSync(jobsPath, before);
  const registry = new ToolRegistry();
  registry.registerAll(createCronTools({ rootHome: home, listPresets: async () => presets, now: () => new Date(now) }));
  const steps = Array.from({ length: 1 + Math.floor(rnd() * 4) }, args), want: string[] = [];
  for (const step of steps) {
    const got: any = await registry.call("cronjob_manage", step, ctx);
    const kind = got.error ? `${step.action}: ${got.error.slice(0, 24)}` : step.action; tally[kind] = (tally[kind] ?? 0) + 1;
    want.push(steady(JSON.stringify(got)));
  }
  let saved = "none"; try { saved = readFileSync(jobsPath, "utf8"); } catch { /* Nothing was saved. */ }
  want.push(saved === "none" ? saved : steady(JSON.stringify(JSON.parse(saved))));
  out.push(JSON.stringify({ kind: "cron_tool", kv: [{ key: "portal:model_presets", value: JSON.stringify(presets) }], home, before, now, ctx, steps, want }));
}
writeFileSync(file, out.join("\n"));
console.log(tally);
