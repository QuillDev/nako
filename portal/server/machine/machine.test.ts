// Parity with the Python machine modules: every case in parity/cases.ts runs through the real Python
// (parity/driver.py) and through the port (parity/run.ts) in the same fresh directory, and each
// result line must be the same text. Needs portal/.venv (scripts/setup.sh) or NAKO_PARITY_PYTHON.
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PANEL_ALL as CASES, ROUND_READ, ROUND_WRITE, type Case } from "./parity/cases.ts";
import { runCases } from "./parity/run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../.venv/bin/python");

test("the machine port gives the same results as the Python modules on every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-machine-parity-"));
  try {
    const file = join(root, "cases.json");
    writeFileSync(file, JSON.stringify(CASES));
    const out = Bun.spawnSync([python, "-I", join(here, "parity/driver.py"), file, join(root, "work")], { stdout: "pipe", stderr: "pipe" });
    if (out.exitCode !== 0) throw new Error(`driver.py failed:\n${out.stderr.toString()}`);
    const expected = out.stdout.toString().split("\n").slice(0, -1);
    const actual = await runCases(CASES, join(root, "work"), python);
    expect(actual.length).toBe(CASES.length);
    actual.forEach((line, i) => expect(line).toBe(expected[i]!));
    console.log(`machine parity: ${CASES.length} cases equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

function driver(cases: Case[], root: string, keep = false) {
  const dir = mkdtempSync(join(tmpdir(), "nako-machine-cases-"));
  try {
    const file = join(dir, "cases.json");
    writeFileSync(file, JSON.stringify(cases));
    const out = Bun.spawnSync([python, "-I", join(here, "parity/driver.py"), file, root, ...(keep ? ["--keep"] : [])], { stdout: "pipe", stderr: "pipe" });
    if (out.exitCode !== 0) throw new Error(`driver.py failed:\n${out.stderr.toString()}`);
    return out.stdout.toString().split("\n").slice(0, -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a job file Python writes reads the same in Bun, and the reverse", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-machine-round-"));
  try {
    // Each side starts and runs the jobs in the same folder (the folder ends up in the stored log), one
    // after the other; the files they leave are the same text.
    const work = join(root, "work"), py = join(root, "py"), bun = join(root, "bun");
    const pyWrote = driver(ROUND_WRITE, work);
    cpSync(work, py, { recursive: true });
    rmSync(work, { recursive: true, force: true });
    const bunWrote = await runCases(ROUND_WRITE, work, python);
    cpSync(work, bun, { recursive: true });
    expect(bunWrote).toEqual(pyWrote);
    // Then each side reads both sides' files from that same folder, on a fresh copy each time (reading
    // can start a new job), and all four readings agree.
    const readings: string[][] = [];
    for (const written of [py, bun]) {
      for (const reader of ["py", "bun"]) {
        rmSync(work, { recursive: true, force: true });
        cpSync(written, work, { recursive: true });
        readings.push(reader === "py" ? driver(ROUND_READ, work, true) : await runCases(ROUND_READ, work, python, true));
      }
    }
    for (const lines of readings) expect(lines).toEqual(readings[0]!);
    console.log(`job file round trip: ${ROUND_WRITE.length} jobs written and ${ROUND_READ.length * 4} readings equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("the capitalize and isalnum tables match the Python that runs the portal", async () => {
  const { ALNUM, TITLE_EXCEPTIONS } = await import("./unicode.ts");
  const script = [
    "import json, sys",
    "cs = [c for c in range(sys.maxunicode + 1) if not 0xD800 <= c <= 0xDFFF]",
    "title = [[c, chr(c).title()] for c in cs if chr(c).title() != chr(c).upper()]",
    "alnum = []",
    "for c in range(sys.maxunicode + 1):",
    "    if chr(c).isalnum():",
    "        if alnum and alnum[-1][1] == c - 1: alnum[-1][1] = c",
    "        else: alnum.append([c, c])",
    "print(json.dumps([title, alnum]))",
  ].join("\n");
  const out = Bun.spawnSync([python, "-I", "-c", script], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
  const [title, alnum] = JSON.parse(out.stdout.toString());
  expect(TITLE_EXCEPTIONS).toEqual(title);
  expect(ALNUM).toEqual(alnum);
});
