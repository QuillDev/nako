import type { SessionStore } from "../db/sessions.ts";
import { span } from "../trace.ts";
import type { Credential } from "./auth.ts";
import { ProviderHttpError } from "./http.ts";

export type UsageWindow = { label: string; used_percent: number; resets_at: string | null; scope?: string };
export type AccountStore = Pick<SessionStore, "getKv" | "claimAccount">;
type Route = {
  provider: string;
  label: string;
  accounts: Credential[];
  model: string;
  /** Where the chat's account is saved, so later turns keep using its prompt cache. */
  key?: string;
  signal?: AbortSignal;
  /** Other errors that rule out one account but not the rest. */
  accountError?: (error: ProviderHttpError) => boolean;
  /** Try accounts that look full once nothing else is left. */
  tryFull?: boolean;
};
type Probe = (account: Credential) => Promise<UsageWindow[]>;
/** `last` is the newest known usage. Picking an account can use it until `lastUntil` while a refresh runs. */
type Snapshot = { until: number; windows: Promise<UsageWindow[]>; last?: UsageWindow[]; lastUntil: number };

/** Spreads one provider's work across its signed-in accounts. */
export class AccountPool {
  readonly #cache = new Map<string, Snapshot>();
  readonly #cooldowns = new Map<string, number>();
  readonly #lastUsed = new Map<string, number>();
  #sequence = 0;

  constructor(readonly probe: Probe, private readonly store?: AccountStore, readonly now = Date.now) {}

  windows(account: Credential): Promise<UsageWindow[]> {
    const cached = this.#cache.get(account.source);
    if (cached && cached.until > this.now()) return cached.windows;
    const until = this.now() + 60_000;
    const snapshot: Snapshot = { until, windows: this.probe(account).catch(() => []), last: cached?.last, lastUntil: cached?.lastUntil ?? 0 };
    this.#cache.set(account.source, snapshot);
    void snapshot.windows.then(windows => {
      snapshot.last = windows;
      snapshot.lastUntil = this.now() + 10 * 60_000;
      for (const window of windows) {
        const reset = Date.parse(window.resets_at ?? "");
        if (reset > this.now()) {
          snapshot.until = Math.min(snapshot.until, reset);
          snapshot.lastUntil = Math.min(snapshot.lastUntil, reset);
        }
      }
      return snapshot.until;
    });
    return snapshot.windows;
  }

  #recentWindows(account: Credential): UsageWindow[] | Promise<UsageWindow[]> {
    const refreshed = this.windows(account);
    const snapshot = this.#cache.get(account.source);
    return snapshot?.last && snapshot.lastUntil > this.now() ? snapshot.last : refreshed;
  }

  async candidates(accounts: Credential[], model: string, reserve = false): Promise<Credential[]> {
    const target = model.toLowerCase().replace(/\[1m\]$/, "");
    const scored = await Promise.all(accounts.map(async account => {
      const windows = await this.#recentWindows(account);
      const relevant = windows.filter(w => {
        if (!w.scope) return true;
        const name = w.scope.toLowerCase().replace(/[ .]+/g, "-").replace(/^claude-/, "");
        return target === "claude-" + name || target.startsWith("claude-" + name + "-");
      });
      const score = relevant.length ? Math.max(...relevant.map(w => w.used_percent)) : null;
      return { account, score };
    }));
    const eligible = scored.filter(({ account, score }) => (score === null || score < 100) &&
      (this.#cooldowns.get(account.source + ":" + target) ?? 0) <= this.now() &&
      (this.#cooldowns.get(account.source) ?? 0) <= this.now());
    const ranked = eligible.toSorted((a,b) => ((a.score ?? Infinity) - (b.score ?? Infinity)) ||
      ((this.#lastUsed.get(a.account.source) ?? 0) - (this.#lastUsed.get(b.account.source) ?? 0))).map(row => row.account);
    if (reserve && ranked[0]) this.used(ranked[0]);
    return ranked;
  }

  /** A chat keeps its account while that has room. Otherwise it moves to the least-used one. */
  async pick(available: Credential[], model: string, key?: string): Promise<Credential | undefined> {
    const saved = key && this.store ? await this.store.getKv(key) : null;
    const pinned = available.find(account => account.source === saved);
    if (pinned && (await this.candidates([pinned], model, true)).length) return pinned;

    const eligible = await this.candidates(available, model, true);
    const first = eligible[0];
    if (!first || !key || !this.store) return first;
    const source = await this.store.claimAccount(key, first.source, eligible.map(account => account.source));
    return eligible.find(account => account.source === source);
  }

  /** Runs a request on the picked account, moving to the next one if it is refused before anything was sent back. */
  async *route<T>({ provider, label, accounts, model, key, signal, accountError, tryFull }: Route, run: (account: Credential) => AsyncIterable<T>): AsyncGenerator<T> {
    let available = accounts;
    let lastError: ProviderHttpError | undefined;
    while (available.length) {
      const account = await span("pick account", () => this.pick(available, model, key), { candidates: available.length })
        ?? (tryFull ? available[0] : undefined);
      if (!account) break;
      signal?.throwIfAborted();
      let started = false;
      try {
        for await (const event of run(account)) {
          started = true;
          yield event;
        }
        return;
      } catch (error) {
        if (!(error instanceof ProviderHttpError) || !([401, 402, 429].includes(error.status) || accountError?.(error))) throw error;
        this.failed(account, model, error.status);
        if (started || signal?.aborted) throw error;
        lastError = error;
        available = available.filter(candidate => candidate.source !== account.source);
      }
    }
    throw lastError ?? new ProviderHttpError(provider, 429, `All linked ${label} accounts are at a limit for this model or temporarily unavailable`);
  }

  used(account: Credential) { this.#lastUsed.set(account.source, ++this.#sequence); }

  failed(account: Credential, model: string, status: number) {
    const key = status === 401 ? account.source : account.source + ":" + model.toLowerCase().replace(/\[1m\]$/, "");
    this.#cooldowns.set(key, this.now() + 60_000);
    this.#cache.delete(account.source);
  }

  invalidateAccount(source: string) {
    this.#cache.delete(source);
    for (const key of this.#cooldowns.keys()) {
      if (key === source || key.startsWith(source + ":")) this.#cooldowns.delete(key);
    }
  }

  invalidate() { this.#cache.clear(); this.#cooldowns.clear(); }
}
