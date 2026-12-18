import { closeSync, existsSync, constants, fstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { TurnRequest } from "../agent/runtime.ts";
import { workspaceNetwork, type WorkNetwork } from "./team-network.ts";

const unavailable = { error: "Isolated workspace unavailable" };
const active = new Set<Workspace>();

// User managers may silently ignore resource properties without delegated controllers.
// Check the actual scope before exec. All guest code, arguments and saved state travel on stdin.
const verifyScope = `set -eu
IFS=: read -r version _ group < /proc/self/cgroup
[[ $version == 0 ]]
cd "/sys/fs/cgroup$group"
read -r cpu period < cpu.max
[[ $cpu != max && $cpu -le $((period * 2)) ]]
[[ $(<pids.max) == 256 && $(<memory.max) == 4294967296 && $(<memory.swap.max) == 0 ]]
cd /
exec "$@"`;

function command(inputNames: string[], dir: string) {
  const python = realpathSync("/usr/bin/python3");
  if (!/^\/usr\/bin\/python3\.\d+$/.test(python)) throw new Error("Unsupported runtime");
  const stdlib = python.replace("/bin/", "/lib/");
  const libs = "/usr/lib/x86_64-linux-gnu";
  const programs = `bash dash cat cut date diff du echo env find grep head ls mkdir mv cp rm sort paste sed tail tr
    wc xargs tar gzip gunzip unzip zip jq gs pdftotext strings git node sqlite3 mawk printf chmod touch ln stat file realpath readlink
    tee sleep true false dirname basename timeout sha256sum uniq seq od base64 gcc g++ as ld make
    setsid curl gh openssl magick patch cmp which dd diffstat comm split test install mktemp rmdir
    git-upload-pack git-receive-pack ar ranlib pip pip3 whoami id uname nproc nc locale`.split(/\s+/);
  const optional = ["/usr/lib/git-core", "/usr/share/zoneinfo", "/usr/include", "/usr/lib/postgresql", "/usr/share/postgresql", "/usr/lib/gcc", "/usr/libexec/gcc", "/usr/share/nodejs", "/usr/share/git-core",
    "/usr/share/ghostscript", "/usr/share/color/icc/ghostscript", "/usr/share/fonts/type1/urw-base35", "/usr/share/misc/magic.mgc",
    ...["pip", "numpy", "pandas", "openpyxl", "et_xmlfile", "dateutil", "pytz", "six.py", "pypdf"].map(pkg => `/usr/lib/python3/dist-packages/${pkg}`)];
  // Only package-managed system runtimes, not /usr/local, /etc, procfs or the host's device tree.
  return [
    "/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--expand-environment=no", "--collect", "--description=Isolated team workspace",
    "-p", "TasksMax=256", "-p", "MemoryMax=4G", "-p", "MemorySwapMax=0", "-p", "CPUQuota=200%",
    "-p", "RuntimeMaxSec=3600", "-p", "TimeoutStopSec=1", "--", "/bin/bash", "-c", verifyScope, "sandbox",
    "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--new-session", "--die-with-parent",
    "--clearenv", "--hostname", "workspace", "--uid", "65534", "--gid", "65534", "--cap-drop", "ALL",
    "--setenv", "PATH", "/usr/bin:/usr/lib/postgresql/18/bin", "--setenv", "HOME", "/work", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "PYTHONDONTWRITEBYTECODE", "1", "--setenv", "LD_LIBRARY_PATH", `${libs}/blas:${libs}/lapack`,
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "dash", "/usr/bin/sh",
    "--symlink", "mawk", "/usr/bin/awk", "--symlink", "python3", "/usr/bin/python", "--symlink", "gcc", "/usr/bin/cc",
    "--ro-bind", "/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2",
    "--ro-bind", "/usr/bin/rg", "/usr/bin/rg", "--ro-bind", libs, libs, "--ro-bind", stdlib, stdlib, "--ro-bind", python, "/usr/bin/python3",
    ...programs.flatMap(bin => ["--ro-bind-try", existsSync(`/usr/bin/gnu${bin}`) ? `/usr/bin/gnu${bin}` : `/usr/bin/${bin}`, `/usr/bin/${bin}`]),
    ...optional.flatMap(path => ["--ro-bind-try", path, path]),
    "--dev-bind", "/dev/null", "/dev/null", "--dev-bind", "/dev/urandom", "/dev/urandom",
    "--size", "3221225472", "--tmpfs", "/work", "--size", "536870912", "--tmpfs", "/tmp", "--dir", "/inputs",
    "--ro-bind", join(import.meta.dir, "team-sandbox.py"), "/runner.py",
    "--ro-bind", join(import.meta.dir, "team-xlsx.py"), "/usr/bin/xlsx2csv",
    "--ro-bind", dir, "/egress",
    "--size", "134217728", "--tmpfs", "/dev/shm",
    "--ro-bind", join(import.meta.dir, "team-passwd"), "/etc/passwd",
    "--symlink", "/tmp/hosts", "/etc/hosts",
    "--ro-bind", join(import.meta.dir, "team-proxy.py"), "/proxy.py",
    "--ro-bind", process.execPath, "/usr/bin/bun",
    "--ro-bind", realpathSync(join(import.meta.dir, "../../node_modules/zod")), "/node_modules/zod",
    ...["team-runner", "team-local", "terminal", "web", "execute_code", "files", "vision", "registry", "shared", "waiting", "skill-search"]
      .flatMap(name => ["--ro-bind", join(import.meta.dir, `${name}.ts`), `/tools/${name}.ts`]),
    // glibc's stack lookup and Bun's executable lookup need these names, not real procfs.
    "--symlink", "/usr/bin/bun", "/proc/self/exe", "--ro-bind", join(import.meta.dir, "team-maps"), "/proc/self/maps",
    "--ro-bind", "/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/certs/ca-certificates.crt",
    "--symlink", "/etc/ssl/certs/ca-certificates.crt", "/usr/lib/ssl/cert.pem",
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

function launch(request: TurnRequest, dir: string) {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.getuid?.()) throw Error();
  const fds: number[] = [];
  try {
    const inputs = openInputs(request, fds);
    const proc = Bun.spawn(command(inputs, dir), {
      cwd: "/", env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` },
      stdio: ["pipe", "pipe", "ignore", ...fds],
    });
    return proc;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

export class Workspace {
  constructor(readonly access: WorkNetwork, readonly dispose: () => void, readonly uploads: boolean) {
    this.#timer = setTimeout(this.close, 900_000).unref();
  }
  #check?: Timer;
  #closed = false;
  #idle = false;
  #proc?: ReturnType<typeof launch>;
  #disconnect?: () => void;
  #reader?: ReadableStreamDefaultReader<Uint8Array>;
  #timer: Timer;
  #queue = Promise.resolve();

  close = () => {
    if (this.#closed) return;
    this.#closed = true;
    active.delete(this);
    this.dispose();
    clearInterval(this.#check);
    clearTimeout(this.#timer);
    this.#disconnect?.();
    if (this.#proc?.exitCode === null) this.#proc.kill("SIGKILL");
    this.#proc = undefined;
  };

  call(request: TurnRequest, name: string, args: unknown, signal: AbortSignal) {
    const run = this.#queue.then(async () => {
      this.#idle = false;
      try {
        await this.access.checkAccess();
        signal.throwIfAborted();
        if (this.#closed) throw Error();
        if (!this.#proc) {
          const network = await workspaceNetwork(this.access);
          try {
            if (signal.aborted || this.#closed) throw Error();
            // Prefer an idle guest over rejecting work in a seventh chat. Never evict a tracked job.
            if (active.size >= 6) {
              const idle = Array.from(active).find(guest => guest.#idle);
              if (!idle) throw Error();
              idle.close();
            }
            this.#proc = launch(request, network.dir);
            active.add(this);
            this.#disconnect = network.close;
            void this.#proc.exited.then(this.close, this.close);
            this.#check = setInterval(() => { void this.access.checkAccess().catch(this.close); }, 30_000);
          } catch (error) {
            network.close();
            throw error;
          }
          this.#reader = this.#proc.stdout.getReader();
        }
        clearTimeout(this.#timer);
        this.#timer = setTimeout(this.close, 620_000);
        signal.addEventListener("abort", this.close, { once: true });
        this.#proc.stdin.write(`${JSON.stringify({ name, args })}\n`);
        await this.#proc.stdin.flush();
        const chunks = [];
        let size = 0;
        for (;;) {
          const { value, done } = await this.#reader!.read();
          if (done || (size += value.length) > 12 * 1024 ** 2) throw Error();
          chunks.push(value);
          if (value.includes(10)) break;
        }
        const { result, busy } = z.object({ result: z.unknown(), busy: z.boolean() }).parse(JSON.parse(Buffer.concat(chunks).toString()));
        if (this.#closed) throw Error();
        await this.access.checkAccess();
        if (this.#closed) throw Error();
        clearTimeout(this.#timer);
        this.#idle = !busy;
        this.#timer = setTimeout(this.close, busy ? 3_600_000 : 900_000);
        active.delete(this);
        active.add(this);
        return result;
      } catch {
        this.close();
        return signal.aborted ? { error: "Cancelled" } : unavailable;
      } finally {
        signal.removeEventListener("abort", this.close);
      }
    });
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }
}

// Reuse only while the previous authorization still holds. Access checks include
// live work settings, requester, chat audience and membership. Never carry uploads.
export class Workspaces {
  #sessions = new Map<string, Workspace>();

  async open(request: TurnRequest, access: WorkNetwork) {
    const { id, user_id, account_id, source, chat_id } = request.session;
    const key = JSON.stringify([id, user_id, account_id, source, chat_id, request.accountId]);
    const existing = this.#sessions.get(key);
    if (existing && !existing.uploads && !request.attachments.length) {
      try {
        await existing.access.checkAccess();
        if (this.#sessions.get(key) !== existing) throw Error();
        existing.access.checkAccess = access.checkAccess;
        existing.access.github = access.github;
        return existing;
      } catch { existing.close(); }
    }
    existing?.close();
    const workspace: Workspace = new Workspace({ ...access }, () => {
      if (this.#sessions.get(key) === workspace) this.#sessions.delete(key);
    }, !!request.attachments.length);
    this.#sessions.set(key, workspace);
    return workspace;
  }

  close() {
    for (const workspace of this.#sessions.values()) workspace.close();
  }
}
