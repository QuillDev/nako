import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run, which } from "../api.ts";
import { generateTotp } from "./totp.ts";

export type LoginMethod = "password" | "totp" | "passkey";

/** Non-secret metadata cached in memory and returned by bitwarden_list_logins. */
export type LoginSummary = {
  id: string;
  name: string;
  username: string | null;
  uris: string[];
  methods: LoginMethod[];
  passkey_rp_ids?: string[];
};

/** Secret material held strictly in local memory during a single sign-in call. */
export type LoginSecret = {
  id: string;
  name: string;
  username: string | null;
  password: string | null;
  totpSecret: string | null;
  uris: string[];
  passkeyRpIds: string[];
};

export type ListLoginsResult = {
  logins: LoginSummary[];
  total: number;
  cached: boolean;
  synced_at: number | null;
};

export type BitwardenVault = {
  listLogins(options?: { query?: string; refresh?: boolean }): Promise<ListLoginsResult>;
  getLoginSecret(itemId: string): Promise<LoginSecret>;
  getTotpCode(itemId: string, totpSecret?: string | null): Promise<string | null>;
  warm(): Promise<void>;
  refresh(): Promise<void>;
  close(): Promise<void>;
};

export type BitwardenCredentials = {
  clientId: string;
  clientSecret: string;
  password: string;
  serverUrl?: string;
};

type RawBwItem = {
  id?: unknown;
  type?: unknown;
  name?: unknown;
  login?: {
    username?: unknown;
    password?: unknown;
    totp?: unknown;
    uris?: Array<{ uri?: unknown }>;
    fido2Credentials?: Array<{ rpId?: unknown }>;
  } | null;
};

const CACHE_TTL_MS = 10 * 60_000;
const BW_TIMEOUT_MS = 60_000;
const MAX_RETURNED_LOGINS = 50;

const GOOGLE_SERVICE_HOSTS = new Set([
  "accounts.google.com",
  "calendar.google.com",
  "cloud.google.com",
  "console.cloud.google.com",
  "docs.google.com",
  "drive.google.com",
  "gmail.com",
  "google.com",
  "mail.google.com",
  "meet.google.com",
  "myaccount.google.com",
  "photos.google.com",
  "play.google.com",
  "www.google.com",
  "www.youtube.com",
  "youtu.be",
  "youtube.com",
]);

export function findBwBinary(): string | null {
  const fromPath = which("bw");
  if (fromPath) return fromPath;
  const local = join(homedir(), ".local", "bin", "bw");
  return existsSync(local) ? local : null;
}

export function sanitizeUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return `${parsed.origin}${path}`;
  }
  // Hostname-only entries in Bitwarden (e.g. "google.com" or "acme.okta.com").
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:\/[^?#]*)?$/i.test(trimmed)) {
    return trimmed.replace(/[?#].*$/, "");
  }
  const stripped = trimmed.replace(/[?#].*$/, "");
  return stripped || null;
}

export function extractHost(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  if (!parsed || !parsed.hostname) return null;
  return parsed.hostname.toLowerCase();
}

export function baseDomain(host: string): string {
  const clean = host.toLowerCase().replace(/^www\./, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  // Handle common two-label public suffixes (e.g. co.uk, com.au).
  const lastTwo = parts.slice(-2).join(".");
  if (/^(?:co|com|org|net|gov|edu)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

export function isGooglePropertyHost(host: string): boolean {
  const lower = host.toLowerCase();
  return GOOGLE_SERVICE_HOSTS.has(lower) || lower.endsWith(".google.com") || lower.endsWith(".youtube.com");
}

function uniqueSanitizedUris(entries: Array<{ uri?: unknown }> | undefined): string[] {
  const seen = new Set<string>();
  const uris: string[] = [];
  for (const entry of entries ?? []) {
    const clean = typeof entry?.uri === "string" ? sanitizeUri(entry.uri) : null;
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      uris.push(clean);
    }
  }
  return uris;
}

function uniquePasskeyRpIds(creds: Array<{ rpId?: unknown }> | undefined): string[] {
  const seen = new Set<string>();
  const rps: string[] = [];
  for (const cred of creds ?? []) {
    const rp = typeof cred?.rpId === "string" ? cred.rpId.trim().toLowerCase() : "";
    if (rp && !seen.has(rp)) {
      seen.add(rp);
      rps.push(rp);
    }
  }
  return rps;
}

function summarizeItem(raw: RawBwItem): LoginSummary | null {
  if (raw.type !== 1 || typeof raw.id !== "string" || !raw.id) return null;
  const login = raw.login ?? {};
  const uris = uniqueSanitizedUris(login.uris);
  const passkeyRpIds = uniquePasskeyRpIds(login.fido2Credentials);
  const methods: LoginMethod[] = [];
  if (typeof login.password === "string" && login.password.length > 0) methods.push("password");
  if (typeof login.totp === "string" && login.totp.trim().length > 0) methods.push("totp");
  if (passkeyRpIds.length > 0) methods.push("passkey");
  const username = typeof login.username === "string" && login.username.trim() ? login.username.trim() : null;
  const summary: LoginSummary = {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : "",
    username,
    uris,
    methods,
  };
  if (passkeyRpIds.length > 0) summary.passkey_rp_ids = passkeyRpIds;
  return summary;
}

function parseLoginSecret(raw: RawBwItem): LoginSecret {
  const summary = summarizeItem(raw);
  if (!summary) throw new Error("Bitwarden item is not a login");
  const login = raw.login ?? {};
  return {
    id: summary.id,
    name: summary.name,
    username: summary.username,
    password: typeof login.password === "string" && login.password.length > 0 ? login.password : null,
    totpSecret: typeof login.totp === "string" && login.totp.trim().length > 0 ? login.totp.trim() : null,
    uris: summary.uris,
    passkeyRpIds: summary.passkey_rp_ids ?? [],
  };
}

function scoreLoginMatch(item: LoginSummary, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;
  const queryHost = extractHost(q);
  const queryDomain = queryHost ? baseDomain(queryHost) : null;
  const googleQuery = queryHost ? isGooglePropertyHost(queryHost) : false;

  const hosts = item.uris.map(extractHost).filter((h): h is string => Boolean(h));
  const rpIds = item.passkey_rp_ids ?? [];
  const allHosts = [...hosts, ...rpIds];

  if (queryHost) {
    if (allHosts.some((h) => h === queryHost || h === queryHost.replace(/^www\./, "") || `www.${h}` === queryHost)) {
      return 100;
    }
    if (queryDomain && allHosts.some((h) => baseDomain(h) === queryDomain)) {
      return 80;
    }
    if (googleQuery && allHosts.some((h) => h === "google.com" || h === "accounts.google.com" || h === "www.google.com")) {
      return 70;
    }
  }
  const name = item.name.toLowerCase();
  const username = (item.username ?? "").toLowerCase();
  if (username === q || name === q) return 90;
  if (username.includes(q) || name.includes(q) || item.uris.some((u) => u.toLowerCase().includes(q))) {
    return 50;
  }
  return 0;
}

export function filterLogins(items: readonly LoginSummary[], query?: string): { logins: LoginSummary[]; total: number } {
  if (!query?.trim()) {
    return { logins: items.slice(0, MAX_RETURNED_LOGINS), total: items.length };
  }
  const scored = items
    .map((item) => ({ item, score: scoreLoginMatch(item, query) }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return {
    logins: scored.slice(0, MAX_RETURNED_LOGINS).map((entry) => entry.item),
    total: scored.length,
  };
}

export class CliBitwardenVault implements BitwardenVault {
  readonly #appdataDir: string;
  readonly #getCredentials: () => BitwardenCredentials;
  readonly #bwPath: () => string;
  readonly #now: () => number;
  #session: string | null = null;
  #cache: LoginSummary[] | null = null;
  #syncedAt: number | null = null;
  #unlocking: Promise<string> | null = null;
  #refreshing: Promise<void> | null = null;
  #closed = false;

  constructor(options: {
    rootHome: string;
    getCredentials: () => BitwardenCredentials;
    bwPath?: string;
    now?: () => number;
  }) {
    this.#appdataDir = join(options.rootHome, "bitwarden");
    this.#getCredentials = options.getCredentials;
    this.#bwPath = () => {
      const bin = options.bwPath ?? findBwBinary();
      if (!bin) throw new Error("Bitwarden CLI (bw) is not installed");
      return bin;
    };
    this.#now = options.now ?? (() => Date.now());
  }

  #env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    mkdirSync(this.#appdataDir, { recursive: true, mode: 0o700 });
    const home = homedir();
    const localBin = join(home, ".local", "bin");
    const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
    const path = basePath.split(":").includes(localBin) ? basePath : `${localBin}:${basePath}`;
    return {
      HOME: home,
      PATH: path,
      BITWARDENCLI_APPDATA_DIR: this.#appdataDir,
      NODE_NO_WARNINGS: "1",
      ...extra,
    };
  }

  async #execBw(args: string[], extraEnv: Record<string, string | undefined> = {}, timeoutMs = BW_TIMEOUT_MS) {
    return run([this.#bwPath(), ...args], { env: this.#env(extraEnv), timeoutMs });
  }

  async #ensureSession(): Promise<string> {
    if (this.#closed) throw new Error("Bitwarden module stopped");
    if (this.#session) return this.#session;
    if (this.#unlocking) return this.#unlocking;
    const pending = this.#unlock().finally(() => {
      if (this.#unlocking === pending) this.#unlocking = null;
    });
    this.#unlocking = pending;
    return pending;
  }

  async #unlock(): Promise<string> {
    const creds = this.#getCredentials();
    const statusRes = await this.#execBw(["status"]);
    let status: { status?: string; serverUrl?: string | null } = {};
    if (statusRes.exitCode === 0) {
      try {
        status = JSON.parse(statusRes.stdout) as { status?: string; serverUrl?: string | null };
      } catch {
        status = {};
      }
    }
    const desiredServer = creds.serverUrl?.trim().replace(/\/$/, "") || null;
    const currentServer = status.serverUrl?.trim().replace(/\/$/, "") || null;
    if (desiredServer !== currentServer) {
      if (status.status && status.status !== "unauthenticated") {
        await this.#execBw(["logout"]).catch(() => undefined);
        status.status = "unauthenticated";
      }
      const cfg = await this.#execBw(["config", "server", desiredServer ?? "https://vault.bitwarden.com"]);
      if (cfg.exitCode !== 0) throw new Error("Bitwarden server configuration failed");
    }
    if (!status.status || status.status === "unauthenticated") {
      const login = await this.#execBw(["login", "--apikey", "--quiet"], {
        BW_CLIENTID: creds.clientId,
        BW_CLIENTSECRET: creds.clientSecret,
      });
      if (login.exitCode !== 0) throw new Error("Bitwarden API key login failed");
    }
    const unlock = await this.#execBw(["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], {
      BW_PASSWORD: creds.password,
    });
    const session = unlock.stdout.trim();
    if (unlock.exitCode !== 0 || !session) throw new Error("Bitwarden vault unlock failed");
    if (this.#closed) {
      await this.#execBw(["lock"]).catch(() => undefined);
      throw new Error("Bitwarden module stopped");
    }
    this.#session = session;
    return session;
  }

  async #withSession<T>(fn: (session: string) => Promise<{ ok: true; value: T } | { ok: false; retryable: boolean; error: string }>): Promise<T> {
    const first = await this.#ensureSession();
    const res = await fn(first);
    if (res.ok) return res.value;
    if (!res.retryable) throw new Error(res.error);
    if (this.#session === first) this.#session = null;
    const fresh = await this.#ensureSession();
    const retry = await fn(fresh);
    if (retry.ok) return retry.value;
    throw new Error(retry.error);
  }

  async #refreshCache(syncFirst: boolean): Promise<void> {
    if (this.#refreshing) return this.#refreshing;
    const runRefresh = (async () => {
      const items = await this.#withSession(async (session) => {
        if (syncFirst) {
          const synced = await this.#execBw(["sync", "--quiet"], { BW_SESSION: session });
          if (synced.exitCode !== 0) {
            return { ok: false, retryable: true, error: "Bitwarden vault sync failed" };
          }
        }
        const listed = await this.#execBw(["list", "items"], { BW_SESSION: session });
        if (listed.exitCode !== 0) {
          return { ok: false, retryable: true, error: "Bitwarden failed to list items" };
        }
        try {
          const parsed = JSON.parse(listed.stdout || "[]") as RawBwItem[];
          const summaries = parsed.map(summarizeItem).filter((item): item is LoginSummary => item !== null);
          return { ok: true, value: summaries };
        } catch {
          return { ok: false, retryable: false, error: "Bitwarden returned invalid item data" };
        }
      });
      if (!this.#closed) {
        this.#cache = items;
        this.#syncedAt = this.#now();
      }
    })().finally(() => {
      if (this.#refreshing === runRefresh) this.#refreshing = null;
    });
    this.#refreshing = runRefresh;
    return runRefresh;
  }

  async warm(): Promise<void> {
    if (this.#closed) return;
    await this.#refreshCache(true);
  }

  async refresh(): Promise<void> {
    if (this.#closed) return;
    await this.#refreshCache(true);
  }

  async listLogins(options: { query?: string; refresh?: boolean } = {}): Promise<ListLoginsResult> {
    const fresh = this.#cache !== null && this.#syncedAt !== null && this.#now() - this.#syncedAt < CACHE_TTL_MS;
    const useCache = !options.refresh && fresh;
    if (!useCache) {
      await this.#refreshCache(Boolean(options.refresh || this.#syncedAt === null));
    }
    const { logins, total } = filterLogins(this.#cache ?? [], options.query);
    return { logins, total, cached: useCache, synced_at: this.#syncedAt };
  }

  async getLoginSecret(itemId: string): Promise<LoginSecret> {
    const cleanId = itemId.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(cleanId)) throw new Error("Invalid Bitwarden item ID");
    return this.#withSession(async (session) => {
      const res = await this.#execBw(["get", "item", cleanId], { BW_SESSION: session });
      if (res.exitCode !== 0) {
        const missing = /not found/i.test(res.stderr);
        return {
          ok: false,
          retryable: !missing,
          error: missing ? "Bitwarden login item not found" : "Bitwarden failed to read login item",
        };
      }
      try {
        const raw = JSON.parse(res.stdout) as RawBwItem;
        return { ok: true, value: parseLoginSecret(raw) };
      } catch {
        return { ok: false, retryable: false, error: "Bitwarden returned invalid login item" };
      }
    });
  }

  async getTotpCode(itemId: string, totpSecret?: string | null): Promise<string | null> {
    if (totpSecret) {
      const local = generateTotp(totpSecret, this.#now());
      if (local) {
        // If the current code is about to expire, wait briefly for the next window.
        if (local.remainingMs < 2000 && local.remainingMs > 0) {
          await Bun.sleep(local.remainingMs + 100);
          const fresh = generateTotp(totpSecret, this.#now());
          if (fresh) return fresh.code;
        }
        return local.code;
      }
    }
    const cleanId = itemId.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(cleanId)) throw new Error("Invalid Bitwarden item ID");
    return this.#withSession(async (session) => {
      const res = await this.#execBw(["get", "totp", cleanId], { BW_SESSION: session });
      if (res.exitCode !== 0) {
        return { ok: false, retryable: true, error: "Bitwarden failed to generate TOTP code" };
      }
      const code = res.stdout.trim();
      return { ok: true, value: code || null };
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#session = null;
    this.#cache = null;
    this.#syncedAt = null;
    await this.#execBw(["lock"], {}, 10_000).catch(() => undefined);
  }
}
