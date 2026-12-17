import { closeSync, constants, fstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { TurnRequest } from "../agent/runtime.ts";

type Result = { response: unknown; snapshot?: string };
const unavailable = { response: { error: "Isolated workspace unavailable" } };
let active = 0;

// User managers may silently ignore resource properties without delegated controllers.
// Check the actual scope before exec. All guest code, arguments and saved state travel on stdin.
const verifyScope = `set -eu
IFS=: read -r version _ group < /proc/self/cgroup
[[ $version == 0 ]]
cd "/sys/fs/cgroup$group"
read -r cpu period < cpu.max
[[ $cpu != max && $cpu -le $period ]]
[[ $(<pids.max) == 32 && $(<memory.max) == 536870912 && $(<memory.swap.max) == 0 ]]
cd /
exec "$@"`;

function command(inputNames: string[]) {
  const python = realpathSync("/usr/bin/python3");
  if (!/^\/usr\/bin\/python3\.\d+$/.test(python)) throw new Error("Unsupported runtime");
  const stdlib = python.replace("/bin/", "/lib/");
  const libs = "/usr/lib/x86_64-linux-gnu";
  const programs = `bash dash cat cut date diff du echo env find grep head ls mkdir mv cp rm sort paste sed tail tr
    wc xargs tar gzip gunzip unzip zip jq gs pdftotext strings git node sqlite3 mawk printf chmod touch ln stat file realpath readlink
    tee sleep true false dirname basename timeout sha256sum uniq seq od base64 gcc g++ as ld make`.split(/\s+/);
  const optional = ["/usr/include", "/usr/lib/gcc", "/usr/libexec/gcc", "/usr/share/nodejs", "/usr/share/git-core",
    "/usr/share/ghostscript", "/usr/share/color/icc/ghostscript", "/usr/share/fonts/type1/urw-base35", "/usr/share/misc/magic.mgc",
    ...["numpy", "pandas", "openpyxl", "et_xmlfile", "dateutil", "pytz", "six.py", "pypdf"].map(pkg => `/usr/lib/python3/dist-packages/${pkg}`)];
  // Only package-managed system runtimes, not /usr/local, /etc, procfs or the host's device tree.
  return [
    "/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--expand-environment=no", "--collect", "--description=Isolated team workspace",
    "-p", "TasksMax=32", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", "-p", "CPUQuota=100%",
    "-p", "RuntimeMaxSec=35", "-p", "TimeoutStopSec=1", "--", "/bin/bash", "-c", verifyScope, "sandbox",
    "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--new-session", "--die-with-parent",
    "--clearenv", "--hostname", "workspace", "--uid", "65534", "--gid", "65534", "--cap-drop", "ALL",
    "--setenv", "PATH", "/usr/bin", "--setenv", "HOME", "/work", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "PYTHONDONTWRITEBYTECODE", "1", "--setenv", "LD_LIBRARY_PATH", `${libs}/blas:${libs}/lapack`,
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "dash", "/usr/bin/sh",
    "--symlink", "mawk", "/usr/bin/awk", "--symlink", "python3", "/usr/bin/python", "--symlink", "gcc", "/usr/bin/cc",
    "--ro-bind", "/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
    "--ro-bind", "/usr/bin/rg", "/usr/bin/rg", "--ro-bind", libs, libs, "--ro-bind", stdlib, stdlib, "--ro-bind", python, "/usr/bin/python3",
    ...programs.flatMap(bin => ["--ro-bind-try", `/usr/bin/${bin}`, `/usr/bin/${bin}`]),
    ...optional.flatMap(dir => ["--ro-bind-try", dir, dir]),
    "--dev-bind", "/dev/null", "/dev/null", "--dev-bind", "/dev/urandom", "/dev/urandom",
    "--size", "134217728", "--tmpfs", "/work", "--size", "67108864", "--tmpfs", "/tmp", "--dir", "/inputs",
    "--ro-bind", join(import.meta.dir, "team-sandbox.py"), "/runner.py",
    "--ro-bind", join(import.meta.dir, "team-xlsx.py"), "/usr/bin/xlsx2csv",
    ...inputNames.flatMap((name, i) => ["--ro-bind-data", String(i + 3), name]),
    "--remount-ro", "/", "--chdir", "/work", "--", "/usr/bin/python3", "-ISB", "/runner.py",
  ];
}

function openInputs({ attachments, session, rootHome }: TurnRequest, fds: number[]) {
  if (attachments.length > 10 || !/^[a-zA-Z0-9_-]{1,120}$/.test(session.id)) throw new Error("Invalid uploads");
  const root = join(rootHome, "team-uploads", session.id);
  let total = 0;
  return attachments.map(path => {
    const uuid = basename(dirname(path));
    const name = basename(path);
    if (!z.uuidv4().safeParse(uuid).success || !/^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,119}$/.test(name) ||
        path !== join(root, uuid, name)) throw new Error("Invalid upload");
    // Check the opened inode, not a pathname to be resolved later. bwrap copies this fd.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    fds.push(fd);
    const stat = fstatSync(fd);
    total += stat.size;
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync(`/proc/self/fd/${fd}`) !== path || total > 25 * 1024 ** 2) {
      throw new Error("Unsafe upload");
    }
    return `/inputs/${uuid}/${name}`;
  });
}

export async function runInWorkspace(request: TurnRequest, call: { name: string; args: unknown }, snapshot: string, signal: AbortSignal): Promise<Result> {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.getuid?.()) return unavailable;
  const cancelled = { response: { error: "Cancelled" } };
  if (signal.aborted) return cancelled;
  if (active >= 2) return { response: { error: "Workspace busy, retry later" } };
  const fds: number[] = [];
  active++;
  try {
    const inputs = openInputs(request, fds);
    const proc = Bun.spawn(command(inputs), {
      cwd: "/", env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` },
      stdio: [Buffer.from(JSON.stringify({ ...call, snapshot })), "pipe", "ignore", ...fds],
      signal, timeout: 38_000, killSignal: "SIGKILL", maxBuffer: 14 * 1024 ** 2,
    });
    const [exit, bytes] = await Promise.all([proc.exited, Bun.readableStreamToBytes(proc.stdout)]);
    if (signal.aborted) return cancelled;
    if (exit !== 0) return unavailable;
    // State is opaque and untrusted. Never unpack or interpret it on the host.
    return z.object({ response: z.record(z.string(), z.unknown()), snapshot: z.string().optional() })
      .parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return signal.aborted ? cancelled : unavailable;
  } finally {
    active--;
    for (const fd of fds) closeSync(fd);
  }
}
