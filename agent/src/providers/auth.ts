/**
 * Load credentials from the active home. Member API keys come from the member vault, not
 * the owner environment. Callers can receive credentials; registry status reports metadata.
 */
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memberAgyAccount } from "./member-agy.ts";
import { claudeDirectories } from "./claude-logins.ts";
import { type AuthJson, codexInfo, codexRows, decodeJwtPayload } from "./codex-logins.ts";
import { type AppConfig, loadEnv } from "../config/index.ts";
import type { FetchLike } from "./http.ts";
import { ProviderHttpError } from "./http.ts";

type OAuthCredential = {
  kind: "oauth";
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds; undefined when unknown. */
  expiresAt?: number;
  accountId?: string;
  source: string;
};

export type Credential =
  | { kind: "api-key"; apiKey: string; source: string }
  | OAuthCredential
  | { kind: "cli"; command: string; source: string };

export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";

/** Refresh this long before expiry so a token can't lapse mid-request. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;

export type AuthLoaderOptions = {
  member?: boolean;
  memberKey?: (name: string) => string | undefined;
  rootHome: string;
  config?: AppConfig;
  /** Extra env layered under the root .env (defaults to process.env). */
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  now?: () => number;
  codexTokenUrl?: string;
  /** Override for `agy` lookup; null disables Antigravity. */
  agyCommand?: string | null;
};

type ClaudeLoginFile = {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function writePrivateJson(path: string, payload: unknown): void {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function codexAccountId(accessToken: string): string | undefined {
  const auth = decodeJwtPayload(accessToken)?.["https://api.openai.com/auth"];
  if (auth && typeof auth === "object") {
    const id = (auth as Record<string, unknown>).chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  }
  return undefined;
}

function jwtExpiryMs(token: string): number | undefined {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === "number" ? exp * 1000 : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export class AuthLoader {
  readonly member: boolean;
  readonly #memberKey: AuthLoaderOptions["memberKey"];
  readonly rootHome: string;
  #config: AppConfig;
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  readonly #baseEnv: Record<string, string | undefined>;
  #env: Record<string, string | undefined>;
  readonly #codexTokenUrl: string;
  readonly #agyOverride: string | null | undefined;
  readonly #inflight = new Map<string, Promise<void>>();

  constructor(options: AuthLoaderOptions) {
    this.rootHome = options.rootHome;
    this.member = options.member ?? false;
    this.#memberKey = options.memberKey;
    this.#config = options.config ?? {};
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#baseEnv = options.env ?? process.env;
    this.#env = this.member ? {} : { ...this.#baseEnv, ...loadEnv(options.rootHome) };
    this.#codexTokenUrl = options.codexTokenUrl ?? CODEX_OAUTH_TOKEN_URL;
    this.#agyOverride = options.agyCommand;
  }

  useConfig(config: AppConfig): void {
    this.#config = config;
  }

  reload(): void {
    if (!this.member) this.#env = { ...this.#baseEnv, ...loadEnv(this.rootHome) };
  }

  env(name: string): string | undefined {
    return nonEmpty(this.#env[name]);
  }

  #envKey(names: string[]): Credential | null {
    for (const name of names) {
      const key = this.member && this.#memberKey?.(name);
      if (key) return { kind: "api-key", apiKey: key, source: "vault" };
      const value = this.env(name);
      if (value) return { kind: "api-key", apiKey: value, source: `env:${name}` };
    }
    return null;
  }

  /** Every Claude subscription login on disk, freshest expiry first. */
  #claudeLogins(): Array<{ path: string; file: ClaudeLoginFile }> {

    const out: Array<{ path: string; file: ClaudeLoginFile }> = [];
    for (const dir of claudeDirectories(this.rootHome, this.member ? {} : this.#config)) {
      const path = join(dir, ".credentials.json");
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      const file = readJson<ClaudeLoginFile>(path);
      if (nonEmpty(file?.claudeAiOauth?.accessToken)) out.push({ path, file: file! });
    }
    return out.toSorted((a, b) => (b.file.claudeAiOauth?.expiresAt ?? 0) - (a.file.claudeAiOauth?.expiresAt ?? 0));
  }

  /** The credential for a provider id as it sits on disk, without refreshing. */
  peek(provider: string): Credential | null {
    switch (provider) {
      case "anthropic":
        return this.#envKey(["ANTHROPIC_API_KEY"]);
      case "claude-subscription":
        return this.claudeCredentials()[0] ?? null;
      case "openai":
        return this.#envKey(["OPENAI_API_KEY"]);
      case "openai-codex":
        return this.codexCredentials()[0] ?? null;
      case "openrouter":
        return this.#envKey(["OPENROUTER_API_KEY"]);
      case "fireworks":
        return this.#envKey(["FIREWORKS_API_KEY"]);
      case "gemini":
        return this.#envKey(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
      case "antigravity": {
        if (this.member && !memberAgyAccount(this.rootHome)) return null;
        const command = this.#agyOverride === undefined ? Bun.which("agy") : this.#agyOverride;
        return command ? { kind: "cli", command, source: command } : null;
      }
      default:
        return null;
    }
  }

  claudeCredentials(): Credential[] {
    const token = this.env("CLAUDE_CODE_OAUTH_TOKEN") ?? this.env("ANTHROPIC_OAUTH_TOKEN");
    if (token) return [{ kind: "oauth", accessToken: token, source: "env:CLAUDE_CODE_OAUTH_TOKEN" }];
    return this.#claudeLogins().map(login => {
      const oauth = login.file.claudeAiOauth!;
      return {
        kind: "oauth",
        accessToken: oauth.accessToken!,
        refreshToken: nonEmpty(oauth.refreshToken),
        expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
        source: login.path,
      };
    });
  }

  /** Every ChatGPT login, the active one first. */
  codexCredentials(): OAuthCredential[] {
    const path = join(this.rootHome, "auth.json");
    const auth = readJson<AuthJson>(path) ?? {};
    const active = auth.providers?.["openai-codex"]?.tokens?.access_token;
    const rows = codexRows(auth).toSorted((a, b) => Number(b.access_token === active) - Number(a.access_token === active));
    return rows.flatMap(row => {
      const accessToken = nonEmpty(row.access_token);
      return accessToken ? [{
        kind: "oauth" as const,
        accessToken,
        refreshToken: nonEmpty(row.refresh_token),
        expiresAt: jwtExpiryMs(accessToken),
        accountId: codexAccountId(accessToken),
        source: `${path}#${codexInfo(row).account.id}`,
      }] : [];
    });
  }

  /** The active login, or the ChatGPT login with this `source`. */
  #current(provider: string, source?: string): Credential {
    const cred = source ? this.codexCredentials().find(login => login.source === source) : this.peek(provider);
    if (cred) return cred;
    if (source) throw new ProviderHttpError(provider, 401, "This login was removed");
    throw new Error(`No credentials configured for provider "${provider}"`);
  }

  /** The credential ready to use, refreshing an OAuth token that is expired or about to be. */
  async resolve(provider: string, source?: string): Promise<Credential> {
    const current = this.#current(provider, source);
    if (current.kind !== "oauth" || !current.refreshToken || current.expiresAt === undefined) return current;
    if (current.expiresAt - REFRESH_SKEW_MS > this.#now()) return current;
    return this.refresh(provider, source);
  }

  /** Forces a refresh (also used after a 401). Concurrent callers for a login share one refresh request. */
  async refresh(provider: string, source?: string): Promise<Credential> {
    const cred = this.#current(provider, source);
    if (provider !== "openai-codex") return cred;
    let pending = this.#inflight.get(cred.source);
    if (!pending) {
      pending = this.#refreshCodex(cred).finally(() => this.#inflight.delete(cred.source));
      this.#inflight.set(cred.source, pending);
    }
    await pending;
    return this.#current(provider, source);
  }

  async #postToken(url: string, provider: string, form: Record<string, string>, userAgent: string) {
    const res = await this.#fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": userAgent },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    // Never echo the response body: on success it holds the new tokens.
    // A dead refresh token is a 400, but to callers it means signed out.
    if (!res.ok) throw new ProviderHttpError(`${provider} token refresh`, res.status === 400 ? 401 : res.status, res.status >= 500 ? "" : text);
    const json = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!nonEmpty(json.access_token)) throw new Error(`${provider} token refresh returned no access_token`);
    return json;
  }

  async #refreshCodex(cred: Credential): Promise<void> {
    if (cred.kind !== "oauth" || !cred.refreshToken) {
      throw new ProviderHttpError("openai-codex", 401, "This login has no refresh token; sign in again");
    }
    const json = await this.#postToken(
      this.#codexTokenUrl,
      "openai-codex",
      { grant_type: "refresh_token", refresh_token: cred.refreshToken, client_id: CODEX_OAUTH_CLIENT_ID },
      "nako-bun",
    );
    const lastRefresh = new Date(this.#now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const fresh = { access_token: json.access_token!, refresh_token: nonEmpty(json.refresh_token) ?? cred.refreshToken };
    const path = join(this.rootHome, "auth.json");
    const auth = readJson<AuthJson>(path) ?? {};
    // Every copy of the spent refresh token gets the rotated pair, or it replays a dead grant.
    const spent = (row: { access_token?: unknown; refresh_token?: unknown }) =>
      row.refresh_token === cred.refreshToken || row.access_token === cred.accessToken;
    const active = auth.providers?.["openai-codex"];
    if (active?.tokens && spent(active.tokens)) {
      Object.assign(active.tokens, fresh);
      active.last_refresh = lastRefresh;
    }
    for (const row of auth.credential_pool?.["openai-codex"] ?? []) {
      if (spent(row)) Object.assign(row, fresh, { last_refresh: lastRefresh });
    }
    writePrivateJson(path, auth);
  }
}
