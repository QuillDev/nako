import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type AccountProvider, type LoginResult, saveLogin } from "./accounts.ts";

type Prompt = { attempt: string; mode: "paste"; url: string } |
  { attempt: string; mode: "code"; user_code: string; verification_url: string; poll_interval: number };
type State = { status: "pending" } | { status: "done"; result: LoginResult } | { status: "error"; error: string };
type Attempt = {
  home: string;
  provider: AccountProvider;
  state: State;
  finish: (code: string) => Promise<LoginResult>;
  stop: () => void;
};

function parsePrompt(provider: AccountProvider, attempt: string, output: string): Prompt | undefined {
  const plain = stripVTControlCharacters(output);
  if (provider === "claude-subscription") {
    const url = plain.match(/(https:\/\/claude\.ai\/oauth\/authorize\?\S+)\s/)?.[1];
    if (url) return { attempt, mode: "paste", url };
  } else {
    const verification = "https://auth.openai.com/codex/device";
    const code = plain.slice(plain.indexOf(verification)).match(/^\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\s*$/m)?.[1];
    if (plain.includes(verification) && code) {
      return { attempt, mode: "code", user_code: code, verification_url: verification, poll_interval: 3 };
    }
  }
  return undefined;
}

/** The provider CLI owns OAuth and only writes to a private, per-attempt directory. */
export class ProviderSignIns {
  readonly #attempts = new Map<string, Attempt>();
  constructor(
    readonly changed: (home: string) => void,
    readonly commands = { "claude-subscription": "claude", "openai-codex": "codex" },
  ) {}

  async start(home: string, provider: string): Promise<Prompt> {
    if (provider !== "claude-subscription" && provider !== "openai-codex") throw new Error("Choose ChatGPT or Claude to sign in");
    const claude = provider === "claude-subscription";
    const root = join(home, ".provider-signins");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const directory = mkdtempSync(join(root, "login-"));
    const id = randomUUID();
    const env = { ...process.env, BROWSER: "/bin/true", [claude ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: directory };
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY"]) delete env[name];
    const args = claude ? ["auth", "login", "--claudeai"] : ["login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'];
    const child = spawn(this.commands[provider], args, { env, detached: true, stdio: "pipe" });
    const prompt = Promise.withResolvers<Prompt>();
    const completed = Promise.withResolvers<State>();
    let shown = false;
    let submitted = false;
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    let output = "";
    const read = (chunk: string) => {
      if (shown) return;
      output = (output + chunk).slice(-16384);
      const match = parsePrompt(provider, id, output);
      if (match) {
        shown = true;
        output = "";
        clearTimeout(startTimer);
        prompt.resolve(match);
      }
    };
    const abort = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
    };
    const attempt: Attempt = {
      home, provider, state: { status: "pending" },
      finish: async (value) => {
        if (!claude) throw new Error("Complete the OpenAI sign-in on the provider page");
        const code = value.trim();
        if (!code || /[\r\n]/.test(code)) throw new Error("Paste the code from Claude");
        if (attempt.state.status === "pending" && !submitted) {
          submitted = true;
          finishTimer = setTimeout(abort, 90_000);
          child.stdin.end(code + "\n");
        }
        const state = await completed.promise;
        if (state.status === "done") return state.result;
        throw new Error(state.status === "error" ? state.error : "Sign-in expired");
      },
      stop: () => {
        this.#attempts.delete(id);
        clearTimeout(expiry);
        clearTimeout(startTimer);
        abort();
      },
    };
    this.#attempts.set(id, attempt);
    const expiry = setTimeout(attempt.stop, 15 * 60_000);
    const startTimer = setTimeout(() => {
      prompt.reject(new Error("The provider did not return a sign-in link in time. Try again."));
      attempt.stop();
    }, 25_000);
    child.stdout.setEncoding("utf8").on("data", read);
    child.stderr.setEncoding("utf8").on("data", read);
    child.stdin.on("error", abort);
    child.on("error", () => prompt.reject(new Error(`Could not start the ${claude ? "Claude" : "Codex"} CLI`)));
    child.once("close", (exitCode) => {
      clearTimeout(startTimer);
      clearTimeout(finishTimer);
      try {
        if (!this.#attempts.has(id)) throw new Error("This sign-in expired or was cancelled");
        if (exitCode !== 0 || !shown) throw new Error("Sign-in did not complete. Start it again.");
        const result = saveLogin(home, provider, directory);
        attempt.state = { status: "done", result };
        this.changed(home);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Sign-in failed";
        attempt.state = { status: "error", error: message };
        if (!shown) {
          prompt.reject(new Error(message));
          attempt.stop();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
        completed.resolve(attempt.state);
      }
    });
    return prompt.promise;
  }

  #get(home: string, provider: string, id: string): Attempt {
    const attempt = this.#attempts.get(id);
    if (!attempt || attempt.home !== home || attempt.provider !== provider) throw new Error("This sign-in expired. Start again.");
    return attempt;
  }

  poll(home: string, provider: string, id: string) {
    return this.#get(home, provider, id).state;
  }

  finish(home: string, provider: string, id: string, code: string) {
    return this.#get(home, provider, id).finish(code);
  }

  cancel(home: string, provider: string, id: string) {
    this.#get(home, provider, id).stop();
  }

  shutdown() {
    for (const attempt of this.#attempts.values()) attempt.stop();
  }
}
