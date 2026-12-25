/**
 * Runs original Portal tests one at a time against a built Blood server and says which of them reached it:
 *   bun run.ts <server binary> <test file relative to portal/server> ...
 * A test can pass without asking Blood anything, so "passed" alone proves nothing about Blood.
 */
import "../offline.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const [server, ...files] = process.argv.slice(2);
if (!server || !files.length) throw new Error("Usage: bun run.ts <server binary> <test files>");
const cwd = join(import.meta.dir, "../../../portal/server"), dir = mkdtempSync("/tmp/nako-original-");
// The gateway refuses to send files from a path with a hidden folder, which the usual TMPDIR may be in.
process.env.TMPDIR = dir;
const xml = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const jobs: { file: string; name: string; plain: boolean }[] = [];
for (const [i, file] of files.entries()) {
  const out = join(dir, `${i}.xml`);
  await Bun.spawn([process.execPath, "test", "--reporter=junit", `--reporter-outfile=${out}`, `./${file}`], { cwd, env: process.env, stdout: "ignore", stderr: "ignore" }).exited;
  for (const m of readFileSync(out, "utf8").matchAll(/<testcase ([^>]*?)(\/?)>([\s\S]*?)(?=<testcase|<\/testsuite>)/g)) {
    const field = (key: string) => xml(new RegExp(`(?:^| )${key}="([^"]*)"`).exec(m[1]!)?.[1] ?? "");
    jobs.push({ file, name: field("name"), plain: !m[3]!.includes("<failure") });
  }
}
// The Slack bridge starts a server for every world a test makes, and one test makes eight, so that file gets more than the usual 5 seconds.
const rows: { file: string; name: string; plain: boolean; ran: boolean; pass: boolean; requests: string[] }[] = [];
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (next < jobs.length) {
    const i = next++, job = jobs[i]!, report = join(dir, `${i}.report`), temp = join(dir, `t${i}`);
    // Its own folder, because the Slack bridge finds a test's home by looking for the newest one there.
    mkdirSync(temp);
    const proc = Bun.spawn([process.execPath, "test", ...(job.file.endsWith("slack-channels.test.ts") ? ["--timeout", "30000", "--preload", join(import.meta.dir, "slack.ts")] : ["--preload", join(import.meta.dir, "preload.ts")]), `./${job.file}`, "-t", `${job.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`],
      { cwd, env: { ...process.env, TMPDIR: temp, NAKO_BLOOD_SERVER: resolve(server), NAKO_BLOOD_REPORT: report }, stdout: "pipe", stderr: "pipe" });
    const [a, b] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    const requests = existsSync(report) ? readFileSync(report, "utf8").split("\n").filter((l) => l.startsWith("request")).map((l) => l.split("\t").slice(1).join(" ")) : [];
    rows[i] = { ...job, ran: /\n\s*1 (pass|fail)\b/.test(a + b), pass: /\n\s*1 pass\b/.test(a + b) && proc.exitCode === 0, requests };
  }
}));
rmSync(dir, { recursive: true, force: true });
for (const r of rows) console.log([!r.plain ? "FAILS-WITHOUT-BLOOD" : !r.ran ? "NOT-RUN" : r.pass ? r.requests.length ? "PASS" : "PASS-NOT-ASKED" : "FAIL", r.requests.length, r.file, r.name, r.pass ? "" : r.requests.at(-1) ?? ""].join("\t"));
