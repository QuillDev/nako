// Machine parity uses live Python answers while the modules still exist, or recorded answers after removal.
// From portal/server: PARITY_RECORD=1 bun test machine/machine.test.ts
// PARITY_NO_PYTHON=1 uses only the recorded answers. NAKO_PARITY_PYTHON overrides portal/.venv.
import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PANEL_ALL as CASES, ROUND_READ, ROUND_WRITE, type Case } from "./parity/cases.ts";
import { runCases } from "./parity/run.ts";

const here = import.meta.dir;
const python = process.env.NAKO_PARITY_PYTHON ?? resolve(here, "../../.venv/bin/python");

const live = process.env.PARITY_NO_PYTHON !== "1" &&
  ["environments", "machine_job", "machine_load", "machine_ops", "release_update", "restart_panel", "store"].every(name =>
    existsSync(resolve(here, `../../dashboard/portal/${name}.py`)));
const record = process.env.PARITY_RECORD === "1";
const bun = process.execPath;

function answers<T>(file: string, fromPython: () => T, render: (value: T) => string): T {
  const fixture = join(here, "parity", file);
  if (!live) {
    if (record) throw new Error("Cannot re-record without the Python machine modules");
    return JSON.parse(readFileSync(fixture, "utf8")) as T;
  }
  const value = fromPython();
  const rendered = render(value);
  if (record) writeFileSync(fixture, rendered);
  else if (!existsSync(fixture) || readFileSync(fixture, "utf8") !== rendered) {
    throw new Error(`${file} changed; re-record with PARITY_RECORD=1 bun test machine/machine.test.ts`);
  }
  return value;
}

const jsonLines = (rows: unknown[]) => `[\n${rows.map(row => JSON.stringify(row)).join(",\n")}\n]\n`;

function normalize(line: string, work: string, i: number) {
  const relative = line.replaceAll(join(work, String(i)), ".").replaceAll(bun, "$BUN");
  const home = homedir();
  const uid = process.getuid?.();
  const paths = relative.replaceAll(home + "/", "$HOME/").replaceAll(`"${home}"`, '"$HOME"');
  return uid === undefined ? paths : paths.replaceAll(`gui/${uid}/`, "gui/$UID/").replaceAll(`gui/${uid} `, "gui/$UID ");
}

test("the machine port gives the same results as the Python modules on every case", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-machine-parity-"));
  try {
    const work = join(root, "work");
    const expected = answers("expected.json", () => driver(CASES, work).map((line, i) => normalize(line, work, i)), jsonLines);
    const actual = await runCases(CASES, work, bun);
    expect(expected.length).toBe(CASES.length);
    expect(actual.length).toBe(CASES.length);
    actual.forEach((line, i) => expect(normalize(line, work, i)).toBe(expected[i]!));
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
    const out = Bun.spawnSync([python, "-I", join(here, "parity/driver.py"), file, root, ...(keep ? ["--keep"] : [])], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PARITY_BUN: bun } });
    if (out.exitCode !== 0) throw new Error(`driver.py failed:\n${out.stderr.toString()}`);
    return out.stdout.toString().split("\n").slice(0, -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ROUND_WRITE produces only text files. Store paths relative to the case dir and rebase file contents
// on replay so the reader still opens the real log and fake agent in its current working tree.
function snapshot(dir: string, base: string): Array<[string, string]> {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return snapshot(path, base);
    return [[path.slice(base.length + 1), readFileSync(path, "utf8").replaceAll(base, "$BASE").replaceAll(bun, "$BUN")]];
  });
}

test("a job file Python writes reads the same in Bun, and the reverse", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-machine-round-"));
  try {
    const work = join(root, "work"), pyFiles = join(root, "py"), bunFiles = join(root, "bun");
    const relative = (lines: string[]) => lines.map((line, i) => normalize(line, work, i));
    const expected = answers("round-expected.json", () => {
      const wrote = relative(driver(ROUND_WRITE, work));
      const files = wrote.map((_, i) => snapshot(join(work, String(i)), join(work, String(i))));
      cpSync(work, pyFiles, { recursive: true });
      const read = relative(driver(ROUND_READ, work, true));
      return wrote.map((write, i) => ({ write, files: files[i]!, read: read[i]! }));
    }, jsonLines);
    expect(expected.length).toBe(ROUND_WRITE.length);
    expect(expected.length).toBe(ROUND_READ.length);
    if (!live) {
      for (const [i, row] of expected.entries()) {
        const base = join(pyFiles, String(i));
        for (const [file, text] of row.files) {
          const path = join(base, file);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text.replaceAll("$BASE", join(work, String(i))).replaceAll("$BUN", bun));
        }
      }
    }
    rmSync(work, { recursive: true, force: true });
    const bunWrote = relative(await runCases(ROUND_WRITE, work, bun));
    cpSync(work, bunFiles, { recursive: true });
    expect(bunWrote).toEqual(expected.map(row => row.write));
    const wanted = expected.map(row => row.read);
    for (const written of [pyFiles, bunFiles]) {
      for (const reader of live ? ["py", "bun"] : ["bun"]) {
        rmSync(work, { recursive: true, force: true });
        cpSync(written, work, { recursive: true });
        const read = reader === "py" ? driver(ROUND_READ, work, true) : await runCases(ROUND_READ, work, bun, true);
        expect(relative(read)).toEqual(wanted);
      }
    }
    console.log(`job file round trip: ${ROUND_WRITE.length} jobs written and ${ROUND_READ.length * (live ? 4 : 2)} readings equal`);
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
  const [title, alnum] = answers("unicode-expected.json", () => {
    const out = Bun.spawnSync([python, "-I", "-c", script], { stdout: "pipe", stderr: "pipe" });
    if (out.exitCode !== 0) throw new Error(out.stderr.toString());
    return JSON.parse(out.stdout.toString()) as [typeof TITLE_EXCEPTIONS, typeof ALNUM];
  }, jsonLines);
  expect(TITLE_EXCEPTIONS).toEqual(title);
  expect(ALNUM).toEqual(alnum);
});
