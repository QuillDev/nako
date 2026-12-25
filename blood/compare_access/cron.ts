/**
 * Made-up cron expressions with the TypeScript scheduler's answers, for main.blood to check.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/. It takes about a minute, because never-firing dates search five years:
 *   bun compare_access/cron.ts /tmp/cron.jsonl 300 && blood run --release nako_compare_access.main -- /tmp/cron.jsonl
 *
 * Africa/Casablanca is left out: Bun's own time zone data can be older than the system's.
 */
import "../compare/offline.ts";
import { writeFileSync } from "node:fs";
import { load } from "./checkout.ts";
const { cronMatches, nextCronTime } = await load("portal/server/gateway/cron/scheduler.ts");
let seed = 11;
function rnd() { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const zones = ["UTC", "America/Los_Angeles", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe", "America/St_Johns", "Pacific/Apia", "US/Pacific"];
const lim = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
function field(i: number) {
  const [a, b] = lim[i]!;
  const one = () => { const r = rnd(); const x = int(a, b), y = int(a, b);
    if (r < .35) return "*"; if (r < .45) return `*/${int(1, 20)}`; if (r < .7) return `${x}`; if (r < .8) return `${Math.min(x, y)}-${Math.max(x, y)}`;
    if (r < .87) return `${Math.min(x, y)}-${Math.max(x, y)}/${int(1, 5)}`; if (r < .92) return `${x}/${int(1, 9)}`;
    if (r < .95 && i === 3) return pick(["jan", "FEB", "mar-Jul"]); if (r < .96 && i === 4) return pick(["mon", "SUN", "tue-fri", "fri-7"]);
    return pick([`${x}`, "", "x", `${b + 1}`, `${x}/0`, `${x}/`, "1-2-3", "-", "1/2/3", "*/1.5", "*/1e1", "**", "+1"].slice(0, rnd() < .15 ? 13 : 1)); };
  return rnd() < .15 ? `${one()},${one()}` : one();
}
const answer = (f: () => unknown) => { try { return String(f()); } catch { return "refused"; } };
const out: string[] = []; let refused = 0;
const dst = ["2026-03-08T10:00:00Z", "2026-11-01T09:00:00Z", "2026-03-29T01:00:00Z", "2026-10-25T01:00:00Z", "2026-04-04T15:00:00Z", "2011-12-30T09:00:00Z"].map(Date.parse);
for (let n = 0; n < Number(process.argv[3] ?? 300); n++) {
  const expr = rnd() < .03 ? pick(["@daily", " @Weekly ", "@hourly", "@never", "* * * *", "0 0 30 2 *", "0 0 29 2 *", "0  9\t* * 1"]) : [0, 1, 2, 3, 4].map(field).join(" ");
  const zone = pick(zones), at = rnd() < .5 ? pick(dst) + int(-86400_000, 86400_000) : int(1.2e12, 1.9e12);
  const next = answer(() => nextCronTime(expr, new Date(at), zone).getTime());
  if (next === "refused") refused++;
  out.push(JSON.stringify({ kind: "cron", kv: [], expr, zone, at, want: [answer(() => cronMatches(expr, new Date(at), zone)), next] }));
}
writeFileSync(process.argv[2]!, out.join("\n")); console.log(out.length, "cases,", refused, "refused");
