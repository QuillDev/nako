// Machine parity: the port must give the answers the Python modules gave, recorded in parity/*-expected.json.
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PANEL_ALL as CASES, ROUND_READ, ROUND_WRITE } from "./parity/cases.ts";
import { runCases } from "./parity/run.ts";

const here = import.meta.dir;
const bun = process.execPath;

const recorded = <T>(file: string) => JSON.parse(readFileSync(join(here, "parity", file), "utf8")) as T;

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
    const expected = recorded<string[]>("expected.json");
    const actual = await runCases(CASES, work, bun);
    expect(expected.length).toBe(CASES.length);
    expect(actual.length).toBe(CASES.length);
    actual.forEach((line, i) => expect(normalize(line, work, i)).toBe(expected[i]!));
    console.log(`machine parity: ${CASES.length} cases equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);


test("a job file Python writes reads the same in Bun, and the reverse", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-machine-round-"));
  try {
    const work = join(root, "work"), pyFiles = join(root, "py"), bunFiles = join(root, "bun");
    const relative = (lines: string[]) => lines.map((line, i) => normalize(line, work, i));
    const expected = recorded<{ write: string; files: [string, string][]; read: string }[]>("round-expected.json");
    expect(expected.length).toBe(ROUND_WRITE.length);
    expect(expected.length).toBe(ROUND_READ.length);
    // The job files Python wrote, rebased so the reader opens the real log and fake agent in this working tree.
    for (const [i, row] of expected.entries()) {
      const base = join(pyFiles, String(i));
      for (const [file, text] of row.files) {
        const path = join(base, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text.replaceAll("$BASE", join(work, String(i))).replaceAll("$BUN", bun));
      }
    }
    rmSync(work, { recursive: true, force: true });
    const bunWrote = relative(await runCases(ROUND_WRITE, work, bun));
    cpSync(work, bunFiles, { recursive: true });
    expect(bunWrote).toEqual(expected.map(row => row.write));
    const wanted = expected.map(row => row.read);
    for (const written of [pyFiles, bunFiles]) {
      rmSync(work, { recursive: true, force: true });
      cpSync(written, work, { recursive: true });
      expect(relative(await runCases(ROUND_READ, work, bun, true))).toEqual(wanted);
    }
    console.log(`job file round trip: ${ROUND_WRITE.length} jobs written and ${ROUND_READ.length * 2} readings equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("the capitalize and isalnum tables match the Python that runs the portal", async () => {
  const { ALNUM, TITLE_EXCEPTIONS } = await import("./unicode.ts");
  const [title, alnum] = recorded<[typeof TITLE_EXCEPTIONS, typeof ALNUM]>("unicode-expected.json");
  expect(TITLE_EXCEPTIONS).toEqual(title);
  expect(ALNUM).toEqual(alnum);
});
