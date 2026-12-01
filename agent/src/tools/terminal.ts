import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { z } from "zod";
import type { ToolContext } from "../providers/types.ts";
import type { SecretsVault } from "../vault/vault.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";
import { bashPath, expandPath, headTail, scratchDir, spill, which } from "./shared.ts";

const INLINE_LIMIT = 50_000;
/** The longest a foreground command, or one wait on a background one, may hold a turn. */
const FOREGROUND_LIMIT_S = 600;
const BACKGROUND_BUFFER_LIMIT = 2_000_000;
const SHELL_NOISE = new Set(["_", "SHLVL", "PWD", "OLDPWD", "NAKO_TERM_STATE"]);

type ShellState = { cwd: string; env: Record<string, string> };

type BackgroundProcess = {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  pty: boolean;
  proc: Subprocess;
  output: string;
  delivered: number;
  startedAt: number;
  exitCode: number | null;
  done: Promise<void>;
  killed?: boolean;
};

/** A background process started with notify=true ended on its own; `text` is what its chat should be told. */
export type ProcessExit = { sessionId: string; processId: string; profile: string; platform?: string; chatId?: string; text: string };

const NOTICE_OUTPUT_LIMIT = 4_000;

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return env;
}

function parseEnvDump(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of raw.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!SHELL_NOISE.has(key)) env[key] = entry.slice(eq + 1);
  }
  return env;
}

async function pump(stream: ReadableStream<Uint8Array> | null | undefined, onText: (t: string) => void): Promise<void> {
  if (!stream) return;
  const decoder = new TextDecoder();
  for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
  const rest = decoder.decode();
  if (rest) onText(rest);
}

/**
 * Shell sessions and background processes. Each chat session keeps its own working
 * directory and exported environment between foreground commands.
 */
export class TerminalManager {
  readonly #profileHome: string;
  readonly #vault: SecretsVault | undefined;
  readonly #defaultCwd: string | undefined;
  readonly #shells = new Map<string, ShellState>();
  readonly #procs = new Map<string, BackgroundProcess>();
  readonly #onExit: ((exit: ProcessExit) => void) | undefined;
  #nextId = 1;

  constructor(options: { profileHome: string; vault?: SecretsVault; defaultCwd?: string; onExit?: (exit: ProcessExit) => void }) {
    this.#onExit = options.onExit;
    this.#profileHome = options.profileHome;
    this.#vault = options.vault;
    this.#defaultCwd = options.defaultCwd;
  }

  redact(text: string): string {
    return this.#vault ? this.#vault.redact(text) : text;
  }

  shell(ctx: ToolContext): ShellState {
    let state = this.#shells.get(ctx.sessionId);
    if (!state) {
      state = { cwd: this.#defaultCwd ?? ctx.cwd, env: baseEnv() };
      this.#shells.set(ctx.sessionId, state);
    }
    return state;
  }

  async runForeground(
    ctx: ToolContext,
    command: string,
    options: { timeoutS: number; workdir?: string },
  ): Promise<Record<string, unknown>> {
    const state = this.shell(ctx);
    const cwd = options.workdir ? expandPath(options.workdir, state.cwd) : state.cwd;
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `Working directory not found: ${cwd}` };
    // The EXIT trap records cwd and env even when the command itself calls `exit`.
    const script = `trap '__nako_s=$?; pwd -P > "$NAKO_TERM_STATE/cwd"; env -0 > "$NAKO_TERM_STATE/env"; exit $__nako_s' EXIT\n${command}`;
    const argv = which("setsid") ? ["setsid", "bash", "-c", script] : [bashPath(), "-c", script];
    const stateDir = mkdtempSync(join(scratchDir(this.#profileHome), "term-"));
    const proc = Bun.spawn(argv, {
      cwd,
      env: {
        ...state.env,
        "NAKO_TERM_STATE": stateDir,
        "NAKO_SESSION_ID": ctx.sessionId,
        HERMES_SESSION_ID: ctx.sessionId,
        "NAKO_HOME": this.#profileHome,
        HERMES_HOME: this.#profileHome,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let output = "";
    const append = (t: string) => {
      output += t;
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(proc);
    }, options.timeoutS * 1000);
    const abort = () => killTree(proc);
    ctx.signal?.addEventListener("abort", abort, { once: true });
    try {
      await Promise.all([pump(proc.stdout, append), pump(proc.stderr, append), proc.exited]);
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
    }
    try {
      if (!options.workdir) {
        const newCwd = readFileSync(join(stateDir, "cwd"), "utf8").trim();
        if (newCwd) state.cwd = newCwd;
      }
      state.env = parseEnvDump(readFileSync(join(stateDir, "env"), "utf8"));
    } catch {
      // The shell was killed before its EXIT trap ran; keep the previous state.
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }

    const clean = this.redact(output);
    const result: Record<string, unknown> = { exit_code: timedOut ? 124 : proc.exitCode, cwd: state.cwd };
    if (clean.length > INLINE_LIMIT) {
      const path = spill(this.#profileHome, "terminal", clean);
      result.output = headTail(clean, INLINE_LIMIT, `\n[full output saved to ${path}]`).text;
      result.output_file = path;
    } else {
      result.output = clean;
    }
    if (timedOut) result.error = `Command timed out after ${options.timeoutS}s and was killed`;
    return result;
  }

  startBackground(ctx: ToolContext, command: string, options: { workdir?: string; pty: boolean; notify?: boolean }): BackgroundProcess {
    const state = this.shell(ctx);
    const cwd = options.workdir ? expandPath(options.workdir, state.cwd) : state.cwd;
    const id = `proc_${this.#nextId++}`;
    const argv = which("setsid") && !options.pty ? ["setsid", "bash", "-c", command] : [bashPath(), "-c", command];
    const entry = { id, sessionId: ctx.sessionId, command, cwd, pty: options.pty, output: "", delivered: 0, startedAt: Date.now(), exitCode: null } as BackgroundProcess;
    const append = (t: string) => {
      entry.output += t;
      if (entry.output.length > BACKGROUND_BUFFER_LIMIT) {
        const cut = entry.output.length - BACKGROUND_BUFFER_LIMIT;
        entry.output = entry.output.slice(cut);
        entry.delivered = Math.max(0, entry.delivered - cut);
      }
    };
    if (options.pty) {
      const decoder = new TextDecoder();
      entry.proc = Bun.spawn(argv, {
        cwd,
        env: state.env,
        terminal: { cols: 120, rows: 40, data: (_t, data) => append(decoder.decode(data, { stream: true })) },
      });
      const proc = entry.proc;
      entry.done = (async () => {
        entry.exitCode = await proc.exited;
      })();
    } else {
      entry.proc = Bun.spawn(argv, { cwd, env: state.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const proc = entry.proc as Subprocess<"pipe", "pipe", "pipe">;
      entry.done = (async () => {
        const [, , code] = await Promise.all([pump(proc.stdout, append), pump(proc.stderr, append), proc.exited]);
        entry.exitCode = code;
      })();
    }
    this.#procs.set(id, entry);
    if (options.notify) void entry.done.then(() => this.#notify(entry, ctx));
    return entry;
  }

  /** Tells the chat a process it asked to hear about has ended. One it killed itself is not news. */
  #notify(entry: BackgroundProcess, ctx: ToolContext): void {
    if (entry.killed || !this.#onExit) return;
    const output = this.takeNew(entry).trimEnd().slice(-NOTICE_OUTPUT_LIMIT);
    const seconds = Math.round((Date.now() - entry.startedAt) / 1000);
    const text = [
      `[Background process ${entry.id} exited with code ${entry.exitCode} after ${seconds}s. This is not a message from the user.`,
      `Command: ${entry.command.slice(0, 300)}`,
      output ? `Last output:\n${output}` : "It printed nothing new.",
    ].join("\n") + "]";
    this.#onExit({ sessionId: entry.sessionId, processId: entry.id, profile: ctx.profileName, platform: ctx.platform, chatId: ctx.chatId, text });
  }

  get(id: string): BackgroundProcess | undefined {
    return this.#procs.get(id);
  }

  list(): BackgroundProcess[] {
    return [...this.#procs.values()];
  }

  /** Output produced since the last read, with secrets redacted. */
  takeNew(entry: BackgroundProcess): string {
    const out = entry.output;
    let end = out.length;
    if (this.#vault && entry.exitCode === null) {
      // Hold back a tail that could be the start of a secret still being printed, and never
      // cut through a secret that is already in the buffer, so redaction sees it whole.
      const secrets = this.#vault.allValues().map((s) => s.value).filter((v) => v.length >= 6);
      const longest = Math.max(0, ...secrets.map((v) => v.length));
      end = Math.max(entry.delivered, out.length - Math.max(0, longest - 1));
      for (const value of secrets) {
        for (let at = out.indexOf(value, Math.max(0, entry.delivered - value.length)); at !== -1; at = out.indexOf(value, at + 1)) {
          if (at < end && at + value.length > end) end = at + value.length;
        }
      }
    }
    const fresh = out.slice(entry.delivered, end);
    entry.delivered = end;
    return this.redact(fresh);
  }

  write(entry: BackgroundProcess, data: string): void {
    if (entry.exitCode !== null) throw new Error(`${entry.id} has exited`);
    if (entry.pty) {
      entry.proc.terminal?.write(data);
    } else {
      const stdin = entry.proc.stdin;
      if (!stdin || typeof stdin === "number") throw new Error(`${entry.id} has no stdin`);
      stdin.write(data);
      stdin.flush();
    }
  }

  kill(entry: BackgroundProcess): void {
    if (entry.exitCode !== null) return;
    entry.killed = true;
    killTree(entry.proc);
  }

  shutdown(): void {
    for (const entry of this.#procs.values()) this.kill(entry);
  }
}

function killTree(proc: Subprocess): void {
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    proc.kill("SIGKILL");
  }
}

function describe(entry: BackgroundProcess): Record<string, unknown> {
  return {
    session_id: entry.id,
    command: entry.command,
    cwd: entry.cwd,
    pty: entry.pty,
    status: entry.exitCode === null ? "running" : "exited",
    exit_code: entry.exitCode,
    uptime_s: Math.round((Date.now() - entry.startedAt) / 1000),
  };
}

export function createTerminalTools(manager: TerminalManager): RegisteredTool[] {
  const terminal = defineTool({
    name: "terminal",
    description:
      "Run a shell command. The working directory and exported variables persist between calls in this session. Foreground output over 50K chars is head+tail truncated with the full text saved to a file. background=true starts a tracked process and returns its session_id for process_manage; add notify=true to be told in this chat when it exits. A timeout over 600 runs the command in the background with notify. Never sleep or poll in the foreground for something slow (CI, a review, a deploy, a long job): run the waiting command itself with background=true and notify=true, then end the turn.",
    parameters: z.object({
      command: z.string().min(1),
      background: z.boolean().default(false),
      notify: z.boolean().default(false),
      timeout: z.number().int().min(1).default(180),
      workdir: z.string().optional(),
      pty: z.boolean().default(false),
    }),
    execute: async ({ command, background, notify, timeout, workdir, pty }, ctx) => {
      if (background) {
        const entry = manager.startBackground(ctx, command, { workdir, pty, notify });
        return describe(entry);
      }
      if (timeout > FOREGROUND_LIMIT_S) {
        const entry = manager.startBackground(ctx, command, { workdir, pty, notify: true });
        return { ...describe(entry), note: `A foreground command may run ${FOREGROUND_LIMIT_S}s at most, so this one runs in the background. This chat is told when it exits: end the turn instead of waiting on it.` };
      }
      return manager.runForeground(ctx, command, { timeoutS: timeout, workdir });
    },
  });

  const processManage = defineTool({
    name: "process_manage",
    deferred: true,
    description:
      "Manage background processes started with terminal(background=true): list, poll (new output), wait (until exit or timeout; for a long job prefer notify=true on the terminal call and end the turn), write (raw stdin), submit (stdin plus newline), kill.",
    parameters: z.object({
      action: z.enum(["list", "poll", "wait", "write", "submit", "kill"]),
      session_id: z.string().optional(),
      data: z.string().optional(),
      timeout: z.number().min(0).default(30),
    }),
    execute: async ({ action, session_id, data, timeout }) => {
      if (action === "list") return { processes: manager.list().map(describe) };
      if (!session_id) return { error: `${action} needs session_id` };
      const entry = manager.get(session_id);
      if (!entry) return { error: `No process ${session_id}` };
      switch (action) {
        case "poll":
          return { ...describe(entry), output: manager.takeNew(entry) };
        case "wait": {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([entry.done, new Promise((r) => (timer = setTimeout(r, Math.min(timeout, FOREGROUND_LIMIT_S) * 1000)))]);
          clearTimeout(timer);
          return { ...describe(entry), output: manager.takeNew(entry), timed_out: entry.exitCode === null };
        }
        case "write":
        case "submit": {
          if (data === undefined) return { error: `${action} needs data` };
          manager.write(entry, action === "submit" ? `${data}${entry.pty ? "\r" : "\n"}` : data);
          return describe(entry);
        }
        case "kill":
          manager.kill(entry);
          await entry.done;
          return { ...describe(entry), output: manager.takeNew(entry) };
      }
      return { error: `Unknown action ${action as string}` };
    },
  });

  return [terminal, processManage];
}
