import { realpathSync } from "node:fs";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { Delegation } from "./types.ts";

const parameters = z.strictObject({
  files: z.array(z.strictObject({
    path: z.string().max(160).regex(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/),
    content: z.string().max(64_000),
  })).min(1).max(16).refine(files => {
    const paths = new Set(files.map(file => file.path));
    for (const path of paths) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
        if (paths.has(path.slice(0, i))) return false;
      }
    }
    return paths.has("test.py") && paths.size === files.length;
  }, "Supply unique relative paths including test.py"),
});

// Only this fixed bootstrap runs before seccomp. Python -IS keeps the supplied
// tree off the import path during setup. No guest code runs on the host.
const ready = "ready\n";
const bootstrap = `
import ctypes, json, os, resource, runpy, struct, sys
for key, limit in [(resource.RLIMIT_AS, 128 << 20), (resource.RLIMIT_CPU, 2),
                   (resource.RLIMIT_NOFILE, 32), (resource.RLIMIT_CORE, 0), (resource.RLIMIT_NPROC, 0)]:
    resource.setrlimit(key, (limit, limit))
if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE
    sys.exit(1)
for file in json.load(sys.stdin):
    path = file['path']
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    with open(path, 'x', encoding='utf-8') as f:
        f.write(file['content'])
os.dup2(2, 0)  # Replace the input buffer with /dev/null
os.dup2(1, 2)
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))

# Default EPERM, including sockets, process creation and exec. Allow only
# read-only openat so even empty files can't exhaust tmpfs inodes.
s = ctypes.CDLL('libseccomp.so.2')
s.seccomp_init.restype = ctypes.c_void_p
deny, allow = 0x00050001, 0x7fff0000  # SCMP_ACT_ERRNO(EPERM), SCMP_ACT_ALLOW
ctx = ctypes.c_void_p(s.seccomp_init(deny))
if not ctx:
    sys.exit(1)
# scmp_arg_cmp: flags argument, SCMP_CMP_MASKED_EQ, mask, expected flags
readonly = struct.pack('IIQQ', 2, 7, os.O_ACCMODE | os.O_CREAT | os.O_TRUNC, 0)
for name in b'''read write close lseek pread64 fstat newfstatat statx getdents64 getcwd readlink
                mmap munmap mremap mprotect madvise brk futex getrandom getpid gettid
                rt_sigaction rt_sigprocmask rt_sigreturn clock_gettime clock_nanosleep
                gettimeofday getrusage times exit exit_group openat'''.split():
    nr = s.seccomp_syscall_resolve_name(name)
    if nr < 0 or s.seccomp_rule_add_array(ctx, allow, nr, int(name == b'openat'), readonly) != 0:
        sys.exit(1)
if s.seccomp_load(ctx) != 0:
    sys.exit(1)
sys.stdout.write(${JSON.stringify(ready)})
sys.path.insert(0, '/work')
runpy.run_path('test.py', run_name='__main__')
`;

function command() {
  const python = realpathSync("/usr/bin/python3");
  if (process.platform !== "linux" || process.arch !== "x64" || !/^\/usr\/bin\/python3\.\d+$/.test(python)) {
    throw new Error("Unsupported runtime");
  }
  const stdlib = python.replace("/bin/", "/lib/");
  const libs = ["libc.so.6", "libm.so.6", "libz.so.1", "libexpat.so.1", "libffi.so.8", "libseccomp.so.2"];
  return [
    "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
    "--clearenv", "--hostname", "runner", "--uid", "65534", "--gid", "65534", "--cap-drop", "ALL",
    "--ro-bind", python, "/usr/bin/python3", "--ro-bind", stdlib, stdlib,
    "--ro-bind", "/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
    ...libs.flatMap(lib => ["--ro-bind", `/lib/x86_64-linux-gnu/${lib}`, `/lib/x86_64-linux-gnu/${lib}`]),
    "--size", "4194304", "--tmpfs", "/work", "--remount-ro", "/", "--chdir", "/work",
    "--", "/usr/bin/python3", "-ISBu", "-c", bootstrap,
  ];
}

let active = 0;
const maxBuffer = 16_384 + ready.length;
const unavailable = { error: "Python sandbox unavailable" };

export function codeTools(ctx: Pick<Delegation, "grant" | "check" | "sessionId">): RegisteredTool[] {
  if (ctx.grant.code !== true) return [];
  return [defineTool({
    name: "run_python_tests",
    description: "Run test.py in a fresh isolated Python 3 sandbox. Supply all files as text, including test.py. Limited stdlib, read-only files, no network or subprocesses. 2 CPU seconds, 128 MiB, 16 KiB combined output.",
    parameters,
    execute: async ({ files }, { sessionId, signal }) => {
      const denied = { error: "Code access denied" };
      if (!sessionId || sessionId !== ctx.sessionId) return denied;
      try {
        await ctx.check();
      } catch {
        return denied;
      }
      if (signal?.aborted) return { error: "Cancelled" };
      if (active >= 2) return { error: "Python sandbox busy, try again later" };
      active++;
      try {
        const proc = Bun.spawn(command(), {
          env: {}, cwd: "/", stdin: Buffer.from(JSON.stringify(files)), stdout: "pipe", stderr: "ignore",
          signal, timeout: 4000, killSignal: "SIGKILL", maxBuffer,
        });
        const [exitCode, bytes] = await Promise.all([proc.exited, Bun.readableStreamToBytes(proc.stdout)]);
        if (bytes.length > maxBuffer || exitCode === 137) {
          return { error: "Sandbox stopped, reduce runtime or output to fit limits" };
        }
        const output = new TextDecoder().decode(bytes);
        if (!output.startsWith(ready)) return unavailable;
        return { exitCode, output: output.slice(ready.length) };
      } catch {
        return unavailable;
      } finally {
        active--;
      }
    },
  })];
}
