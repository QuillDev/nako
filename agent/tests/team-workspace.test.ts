import { afterEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest } from "../src/agent/runtime.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { Workspaces } from "../src/tools/team-sandbox.ts";
import { publishTeamFiles, teamWorkspaceTools } from "../src/tools/team-workspace.ts";

const context = { restricted: true, sessionId: "chat", accountId: "member", cwd: "", rootHome: "" };
const pools: Workspaces[] = [];
afterEach(() => { for (const pool of pools.splice(0)) pool.close(); });
function workspaces() {
  const pool = new Workspaces();
  pools.push(pool);
  return pool;
}
function turn(rootHome = "", attachments: string[] = [], exports = new Map<string, Buffer<ArrayBuffer>>(), pool = workspaces(), checkAccess = async () => {}) {
  const tools = new ToolRegistry();
  const request: TurnRequest = {
    session: { id: context.sessionId } as TurnRequest["session"], accountId: context.accountId,
    rootHome, attachments, text: "", history: [], signal: new AbortController().signal,
  };
  const ready = pool.open(request, { checkAccess }).then(workspace => tools.registerAll(teamWorkspaceTools(request, exports, workspace)));
  return async (name: string, args: unknown, overrides = {}) => {
    await ready;
    return tools.call(name, args, { ...context, ...overrides });
  };
}

const uid = process.getuid?.();
const supported = process.platform === "linux" && process.arch === "x64" && !!uid &&
  ["/usr/bin/systemd-run", "/usr/bin/bwrap", "/usr/bin/rg", "/usr/bin/openssl", "/etc/ssl/certs/ca-certificates.crt", "/usr/bin/python3", "/lib/x86_64-linux-gnu/libseccomp.so.2"].every(existsSync) &&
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

test.skipIf(!supported)("a workspace can edit, search and run a project and analyze outputs; others start empty", async () => {
  const exports = new Map<string, Buffer<ArrayBuffer>>();
  const call = turn("", [], exports);
  const path = "src/sum.py";
  const code = `import csv\nprint(sum(int(x['qty']) for x in csv.DictReader(open('rows.csv'))) * 2)`;
  await Promise.all([
    call("write_file", { path, content: code }),
    call("write_file", { path: "rows.csv", content: "qty\n10\n4\n" }),
  ]);
  expect(await call("search_files", { pattern: "DictReader" })).toMatchObject({ matches: [expect.stringContaining("src/sum.py")] });
  expect(await call("patch", { path, old_string: "* 2", new_string: "* 3" })).toMatchObject({ replacements: 1 });
  expect(await call("terminal", { command: "python3 src/sum.py > total.txt && cat total.txt" })).toMatchObject({ exit_code: 0, output: "42\n" });
  expect(await call("execute_code", { code: `import sqlite3
with sqlite3.connect('totals.db') as db:
    db.execute('create table totals(qty integer)')
    db.execute('insert into totals values (?)', (int(open('total.txt').read()),))
    print(db.execute('select sum(qty) from totals').fetchone()[0])` })).toMatchObject({ error: null, stdout: "42\n" });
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
assert not Path('/proc/1').exists() and not Path('/etc/shadow').exists() and not Path('/home').exists()
assert 'NAKO_BUN_HOME' not in os.environ and 'XDG_RUNTIME_DIR' not in os.environ
assert not list(Path('/inputs').glob('**/other*'))
for attempt in [lambda: socket.socket(socket.AF_VSOCK), lambda: socket.socket(socket.AF_NETLINK), lambda: socket.create_connection(('127.0.0.1', 8650)), lambda: f.write_text('changed'), lambda: os.link(f, 'alias')]:
    try: attempt()
    except OSError: pass
    else: raise AssertionError('operation succeeded')
os.symlink(${JSON.stringify(other)}, 'escape')
assert subprocess.run(['cat', 'escape'], stderr=subprocess.DEVNULL).returncode != 0
print(sum(int(r['qty']) for r in csv.DictReader(f.open())))`;
    expect(await call("execute_code", { code })).toMatchObject({ error: null, stdout: "8\n" });
    expect(await call("write_file", { path: input, content: "changed" })).toHaveProperty("error");
    await call("write_file", { path: "escape", content: "new" });
    expect(readFileSync(path, "utf8")).toBe("qty\n5\n3\n");
    expect(readFileSync(other, "utf8")).toBe("private");
    for (const link of [symlinkSync, linkSync]) {
      unlinkSync(path);
      link(other, path);
      expect(await call("read_file", { path: input })).toMatchObject({ content: expect.stringContaining("1|qty") });
      expect(await turn(root, attachments)("read_file", { path: input })).toEqual({ error: "Isolated workspace unavailable" });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(!supported)("a project survives a failed command, with large output saved inside the guest", async () => {
  const call = turn();
  expect(await call("terminal", { command: "echo saved > report; sleep 10", timeout: 1 })).toMatchObject({ exit_code: 124 });
  const result = await call("terminal", { command: "python3 -c 'print(12345 * \"A long line\")'" }) as { output_file: string };
  expect(result.output_file).toStartWith("/work/");
  expect(await call("terminal", { command: `wc -c < ${result.output_file}` })).toMatchObject({ output: "135796\n" });
  expect(await call("read_file", { path: "report" })).toMatchObject({ content: "1|saved" });
}, 10_000);

test.skipIf(!supported)("background tasks and worktrees continue across authorized turns but not after revocation", async () => {
  const pool = workspaces();
  let active = true;
  const check = async () => { if (!active) throw Error(); };
  const first = turn("", [], undefined, pool, check);
  const job = await first("terminal", { command: "git init -q && git commit -qm start --allow-empty && git worktree add -qb task task && echo ready > task/result", background: true }) as { session_id: string };
  const next = turn("", [], undefined, pool, check);
  expect(await next("process_manage", { action: "wait", session_id: job.session_id })).toMatchObject({ exit_code: 0 });
  expect(await next("terminal", { command: "cat task/result" })).toMatchObject({ output: "ready\n" });
  active = false;
  expect(await next("read_file", { path: "task/result" })).toHaveProperty("error");
  const fresh = turn("", [], undefined, pool);
  expect(await fresh("terminal", { command: "test ! -e task/result" })).toMatchObject({ exit_code: 0 });
}, 10_000);

test.skipIf(!supported || !existsSync("/usr/bin/gh"))("the normal CLI follows a tracked link through the work identity without host or metadata access", async () => {
  const tools = new ToolRegistry();
  const request: TurnRequest = {
    session: { id: context.sessionId } as TurnRequest["session"], accountId: context.accountId,
    rootHome: "", attachments: [], text: "", history: [], signal: new AbortController().signal,
  };
  const guest = await workspaces().open(request, {
    checkAccess: async () => {},
    github: async input => new URL(input.url).pathname === "/graphql"
      ? Response.json({ data: { repository: { pullRequest: { id: "pr", number: 4, title: "New work" } } } })
      : new Response("diff --git a/new.py b/new.py\nnew file mode 100644\n+print(42)\n"),
  });
  tools.registerAll(teamWorkspaceTools(request, new Map(), guest));
  const command = `url='https://github.com/project/app/pull/4?utm_source=chat&utm_medium=notification'
    gh pr view "$url" --json title --jq .title && gh pr diff "$url"`;
  expect(await tools.call("terminal", { command }, context)).toMatchObject({ exit_code: 0, output: expect.stringContaining("New work\ndiff --git a/new.py b/new.py\nnew file mode 100644\n+print(42)") });
  const denied = `import socket
for target in ['127.0.0.1', '169.254.169.254', '10.0.0.1']:
    with socket.create_connection(('127.0.0.1', 8181)) as sock:
        sock.sendall(f'CONNECT {target}:443 HTTP/1.0\\r\\n\\r\\n'.encode())
        assert b'403' in sock.recv(100)`;
  expect(await tools.call("execute_code", { code: denied }, context)).toMatchObject({ error: null });
}, 10_000);
