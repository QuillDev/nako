import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest } from "../src/agent/runtime.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { publishTeamFiles, teamWorkspaceTools } from "../src/tools/team-workspace.ts";

const context = { restricted: true, sessionId: "chat", accountId: "member", cwd: "", rootHome: "" };
function turn(rootHome = "", attachments: string[] = [], exports = new Map<string, Buffer<ArrayBuffer>>()) {
  const tools = new ToolRegistry();
  tools.registerAll(teamWorkspaceTools({
    session: { id: context.sessionId } as TurnRequest["session"], accountId: context.accountId,
    rootHome, attachments, text: "", history: [], signal: new AbortController().signal,
  }, exports));
  return (name: string, args: unknown, overrides = {}) => tools.call(name, args, { ...context, ...overrides });
}

const uid = process.getuid?.();
const supported = process.platform === "linux" && process.arch === "x64" && !!uid &&
  ["/usr/bin/systemd-run", "/usr/bin/bwrap", "/usr/bin/rg", "/usr/bin/python3", "/lib/x86_64-linux-gnu/libseccomp.so.2"].every(existsSync) &&
  Bun.spawnSync([
    "/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--expand-environment=no", "-p", "TasksMax=32", "-p", "CPUQuota=100%", "-p", "MemoryMax=512M",
    "--", "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--ro-bind", "/usr/bin/true", "/true",
    "--ro-bind", "/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
    "--ro-bind", "/lib/x86_64-linux-gnu/libc.so.6", "/lib/x86_64-linux-gnu/libc.so.6", "/true",
  ], { env: { XDG_RUNTIME_DIR: `/run/user/${uid}` }, timeout: 3000 }).success;

test("workspace cannot be invoked for another account or session", async () => {
  const call = turn();
  for (const other of [{ sessionId: "other" }, { accountId: "other" }, { restricted: false }]) {
    expect(await call("terminal", { command: "echo yes" }, other)).toEqual({ error: "Workspace access denied" });
  }
});

test("Portal publishes only the exact files attached in the answer for this chat", () => {
  const rootHome = mkdtempSync(join(tmpdir(), "team-exports-"));
  try {
    const request = { rootHome, session: { id: "chat", source: "portal" } } as TurnRequest;
    const final = `/team-exports/chat/${crypto.randomUUID()}/report.csv_final.txt`;
    const other = `/team-exports/other/${crypto.randomUUID()}/other.txt`;
    const example = `/team-exports/chat/${crypto.randomUUID()}/example.txt`;
    const files = new Map([final, other, example].map(path => [path, Buffer.from(path)]));
    const reply = ["done", `MEDIA:${final}`, `MEDIA:${other}`, "```", `MEDIA:${example}`, "```"].join("\n");
    publishTeamFiles(request, files, reply);
    expect(readFileSync(join(rootHome, final), "utf8")).toBe(final);
    for (const path of [other, other.replace("/other/", "/chat/"), example]) expect(existsSync(join(rootHome, path))).toBe(false);
  } finally {
    rmSync(rootHome, { recursive: true, force: true });
  }
});

test.skipIf(supported)("missing isolation never falls back to running on the host", async () => {
  const call = turn();
  expect(await call("terminal", { command: "echo yes" })).toEqual({ error: "Isolated workspace unavailable" });
});

test.skipIf(!supported)("one turn can edit, search and run a project and analyze its outputs; the next starts empty", async () => {
  const exports = new Map<string, Buffer<ArrayBuffer>>();
  const call = turn("", [], exports);
  const path = "src/sum.py";
  const code = `import csv\nprint(sum(int(x['qty']) for x in csv.DictReader(open('rows.csv'))) * 2)`;
  await Promise.all([
    call("write_file", { path, content: code }),
    call("write_file", { path: "rows.csv", content: "qty\n10\n4\n" }),
  ]);
  expect(await call("search_files", { pattern: "DictReader" })).toMatchObject({ matches: [expect.stringContaining("src/sum.py")] });
  expect(await call("patch", { path, old_string: "* 2", new_string: "* 3" })).toEqual({ replacements: 1 });
  expect(await call("terminal", { command: "python3 src/sum.py > total.txt && cat total.txt" })).toMatchObject({ exit_code: 0, output: "42\n" });
  expect(await call("execute_code", { code: `import sqlite3
with sqlite3.connect('totals.db') as db:
    db.execute('create table totals(qty integer)')
    db.execute('insert into totals values (?)', (int(open('total.txt').read()),))
    print(db.execute('select sum(qty) from totals').fetchone()[0])` })).toMatchObject({ exit_code: 0, stdout: "42\n" });
  expect(await call("read_file", { path: "total.txt" })).toMatchObject({ content: "1|42" });
  const report = await call("export_file", { path: "total.txt" }) as { media: string };
  expect(report.media).toMatch(/^MEDIA:\/team-exports\/chat\/[^/]+\/total.txt$/);
  expect(exports.get(report.media.slice(6))?.toString()).toBe("42\n");
  expect(await call("export_file", { path: "/usr/bin/bash" })).toHaveProperty("error");
  expect(exports.size).toBe(1);
  const next = turn();
  expect(await next("export_file", { path: "total.txt" })).toHaveProperty("error");
  expect(await next("terminal", { command: "test ! -e total.txt && test ! -e totals.db" })).toMatchObject({ exit_code: 0 });
}, 15_000);

test.skipIf(!supported)("only current uploads are visible, read-only; no host environment, file, process, link or socket access", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-"));
  const uuid = crypto.randomUUID();
  const uploads = join(root, "team-uploads", context.sessionId, uuid);
  const path = join(uploads, "Sales data.csv");
  const other = join(root, "other.csv");
  const input = `/inputs/${uuid}/Sales data.csv`;
  try {
    mkdirSync(uploads, { recursive: true });
    writeFileSync(other, "private");
    writeFileSync(path, "qty\n5\n3\n");
    const attachments: string[] = [];
    const call = turn(root, attachments);
    attachments.push(path);
    const code = `import os, socket, subprocess, csv
from pathlib import Path
f = Path(${JSON.stringify(input)})
assert not Path(${JSON.stringify(other)}).exists()
assert not Path('/proc').exists() and not Path('/etc').exists() and not Path('/home').exists()
assert 'NAKO_BUN_HOME' not in os.environ and 'XDG_RUNTIME_DIR' not in os.environ
assert not list(Path('/inputs').glob('**/other*'))
for attempt in [socket.socket, lambda: socket.socket(socket.AF_UNIX), lambda: f.write_text('changed'), lambda: os.link(f, 'alias')]:
    try: attempt()
    except OSError: pass
    else: raise AssertionError('operation succeeded')
os.symlink(${JSON.stringify(other)}, 'escape')
assert subprocess.run(['cat', 'escape'], stderr=subprocess.DEVNULL).returncode != 0
print(sum(int(r['qty']) for r in csv.DictReader(f.open())))`;
    expect(await call("execute_code", { code })).toMatchObject({ exit_code: 0, stdout: "8\n" });
    expect(await call("write_file", { path: input, content: "changed" })).toMatchObject({ error: expect.stringContaining("Read-only") });
    expect(await call("write_file", { path: "escape", content: "new" })).toMatchObject({ bytes_written: 3 });
    expect(readFileSync(path, "utf8")).toBe("qty\n5\n3\n");
    expect(readFileSync(other, "utf8")).toBe("private");
    for (const link of [symlinkSync, linkSync]) {
      unlinkSync(path);
      link(other, path);
      expect(await call("read_file", { path: input })).toEqual({ error: "Isolated workspace unavailable" });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(!supported)("timeouts and excess output stop commands and leave the last good files intact", async () => {
  const call = turn();
  await call("terminal", { command: "echo original > report" });
  expect(await call("terminal", { command: "echo overwritten > report; sleep 10", timeout: 1 })).toMatchObject({ error: expect.stringContaining("timed out") });
  expect(await call("terminal", { command: "rm report; python3 -c 'print(12345 * \"A long line\")'" })).toMatchObject({ error: expect.stringContaining("Output exceeds") });
  expect(await call("read_file", { path: "report" })).toMatchObject({ content: "1|original" });
}, 10_000);
