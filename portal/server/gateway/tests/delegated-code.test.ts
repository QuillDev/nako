import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { codeTools } from "../delegation/code.ts";

const context = { sessionId: "chat", accountId: "member", rootHome: "/", cwd: "/" };

function runner(code?: boolean, check = async () => {}) {
  const registry = new ToolRegistry();
  registry.registerAll(codeTools({ sessionId: "chat", grant: { code }, check }));
  return (content: string, files: { path: string; content: string }[] = [], sessionId = "chat") =>
    registry.call("run_python_tests", { files: [{ path: "test.py", content }, ...files] }, { ...context, sessionId });
}

test("ungranted, revoked and unrelated chats cannot run even a valid script", async () => {
  const script = "print(42)";
  expect(await runner()(script)).toMatchObject({ error: expect.stringContaining("Unknown tool") });
  const revoked = runner(true, async () => { throw new Error("revoked"); });
  expect(await revoked(script)).toEqual({ error: "Code access denied" });
  expect(await runner(true)(script, [], "another")).toEqual({ error: "Code access denied" });
});

test("the runner rejects paths outside its workspace and duplicate entry points", async () => {
  const run = runner(true);
  for (const path of ["../test.py", "/test.py", "test.py", "test.py/nested"]) {
    expect(await run("print(42)", [{ path, content: "pass" }])).toMatchObject({ error: expect.stringContaining("Invalid arguments") });
  }
});

const supported = process.platform === "linux" && process.arch === "x64" &&
  ["/usr/bin/bwrap", "/usr/bin/python3", "/lib/x86_64-linux-gnu/libseccomp.so.2"].every(path => existsSync(path)) &&
  Bun.spawnSync([
    "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--ro-bind", "/usr/bin/true", "/true",
    "--ro-bind", "/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
    "--ro-bind", "/lib/x86_64-linux-gnu/libc.so.6", "/lib/x86_64-linux-gnu/libc.so.6", "/true",
  ], { env: {}, timeout: 3000 }).success;

test.skipIf(supported)("missing sandbox support never falls back to a host interpreter", async () => {
  expect(await runner(true)("print(42)")).toEqual({ error: "Python sandbox unavailable" });
});

test.skipIf(!supported)("tests import supplied code without host files, environment, sockets or child processes", async () => {
  const run = runner(true);
  const result = await run(`
import os, socket, unittest
from src.calc import double
assert not os.path.exists('/etc/passwd') and not os.path.exists('/proc')
assert 'HOME' not in os.environ and 'PATH' not in os.environ
class Tests(unittest.TestCase):
    def test_double(self):
        self.assertEqual(double(5), 10)
        self.assertRaises(PermissionError, socket.socket)
        self.assertRaises(PermissionError, os.fork)
        self.assertRaises(PermissionError, open, "scratch", "w")
unittest.main()
`, [{ path: "src/calc.py", content: "def double(n): return n * 2" }]);
  expect(result).toMatchObject({ exitCode: 0, output: expect.stringContaining("Ran 1 test") });
  expect(await run("from src.calc import double")).toMatchObject({ exitCode: 1, output: expect.stringContaining("ModuleNotFoundError") });
});

test.skipIf(!supported)("excess output is refused, not reported as a passing test", async () => {
  expect(await runner(true)("print('x' * 200000)")).toMatchObject({ error: expect.stringContaining("limit") });
});
