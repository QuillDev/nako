// subprocess.run as the machine modules call it: the same argument checks, exec errors, timeouts,
// return codes and text decoding, so a port that runs a command fails where Python fails.
import { closeSync, openSync, statSync } from "node:fs";
import { constants } from "node:os";
import { pyStr as str, pyTypeName as typeName } from "../store/python.ts";
import { decodeUtf8, PyError, pyOSError, pyReprAny as repr } from "./py.ts";

/** How a command's output is taken: appended to a log file, captured as text, or captured and dropped. */
export type RunMode = { log: string } | { capture: "text" | "bytes" };
export type RunResult = { returncode: number; stdout: string | null };
/** subprocess.run(argv, timeout=..., ...): resolves with the exit code (and text stdout), or throws what Python raises. */
export type Runner = (argv: unknown[], timeout: number, mode: RunMode) => Promise<RunResult>;

const ERRNO: Record<string, [number, string, string]> = {
  ENOENT: [2, "FileNotFoundError", "No such file or directory"],
  EACCES: [13, "PermissionError", "Permission denied"],
  ENOEXEC: [8, "OSError", "Exec format error"],
  ENOTDIR: [20, "NotADirectoryError", "Not a directory"],
  ELOOP: [40, "OSError", "Too many levels of symbolic links"],
  ENAMETOOLONG: [36, "OSError", "File name too long"],
  EPERM: [1, "PermissionError", "Operation not permitted"],
  E2BIG: [7, "OSError", "Argument list too long"],
};

/** The OSError classes run() callers catch. */
export const OS_ERRORS = new Set(["OSError", "FileNotFoundError", "PermissionError", "NotADirectoryError", "IsADirectoryError", "FileExistsError"]);
export const isOSError = (error: unknown) => error instanceof PyError && OS_ERRORS.has(error.type);
export const isTimeout = (error: unknown) => error instanceof PyError && error.type === "TimeoutExpired";

/** Popen's checks on argv, in its order: an empty list, then each item's type and null bytes. */
export function checkArgv(argv: unknown[]): string[] {
  if (!argv.length) throw new PyError("IndexError", "list index out of range");
  for (const arg of argv) {
    if (typeof arg !== "string") throw new PyError("TypeError", `expected str, bytes or os.PathLike object, not ${typeName(arg)}`);
    if (arg.includes("\0")) throw new PyError("ValueError", "embedded null byte");
  }
  return argv as string[];
}

/** The file exec runs for argv[0]: as given when it has a slash, else the first executable on PATH. */
function program(name: string): string {
  if (name === "") throw Object.assign(new Error(name), { code: "EACCES" });
  if (name.includes("/")) return name;
  let denied = false;
  for (const dir of (process.env.PATH ?? "/bin:/usr/bin").split(":")) {
    const path = dir ? `${dir}/${name}` : name;
    try {
      const st = statSync(path);
      if (st.isFile() && (st.mode & 0o111) !== 0) return path;
      denied = true;
    } catch {
      continue;
    }
  }
  throw Object.assign(new Error(name), { code: denied ? "EACCES" : "ENOENT" });
}

function execError(error: unknown, name: string): PyError {
  const known = ERRNO[(error as { code?: string }).code ?? ""];
  if (!known) throw error;
  const [errno, type, text] = known;
  return new PyError(type, `[Errno ${errno}] ${text}: ${repr(name)}`);
}

const universal = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

/** The real subprocess.run. Children get this process's current environment (PATH included). */
export const runProcess: Runner = async (argv, timeout, mode) => {
  const args = checkArgv(argv);
  let logFd: number | undefined;
  if ("log" in mode) {
    try {
      logFd = openSync(mode.log, "a");
    } catch (error) {
      throw pyOSError(error, mode.log);
    }
  }
  try {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      const out = logFd ?? "pipe";
      proc = Bun.spawn([program(args[0]!), ...args.slice(1)], { argv0: args[0], stdin: "ignore", stdout: out, stderr: out, env: { ...process.env } });
    } catch (error) {
      throw execError(error, args[0]!);
    }
    const reads = logFd === undefined
      ? [new Response(proc.stdout as ReadableStream).bytes(), new Response(proc.stderr as ReadableStream).bytes()]
      : [Promise.resolve(new Uint8Array()), Promise.resolve(new Uint8Array())];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">(done => (timer = setTimeout(() => done("timeout"), Math.max(0, timeout * 1000))));
    const finished = await Promise.race([Promise.all([...reads, proc.exited]), expired]);
    clearTimeout(timer);
    if (finished === "timeout") {
      proc.kill("SIGKILL");
      await proc.exited;
      throw new PyError("TimeoutExpired", `Command ${repr(args)} timed out after ${str(timeout)} seconds`);
    }
    const [stdout, stderr] = finished as unknown as [Uint8Array, Uint8Array];
    let text: string | null = null;
    if ("capture" in mode && mode.capture === "text") {
      text = universal(decodeUtf8(stdout));
      universal(decodeUtf8(stderr));
    }
    const signal = proc.signalCode as keyof typeof constants.signals | null;
    return { returncode: proc.exitCode ?? -(signal ? constants.signals[signal] : 0), stdout: text };
  } finally {
    if (logFd !== undefined) closeSync(logFd);
  }
};
