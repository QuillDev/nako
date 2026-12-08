/**
 * Shared AppDatabase handle for the portal server (SQLite or Postgres).
 * Opens the agent's unified database lazily for the active home and runs the one-time
 * idempotent migration of legacy chat groups, thread meta, PR links, and model picks from portal.db.
 */
import type { Database as BunSqlite } from "bun:sqlite";
import { resolveDatabaseTarget } from "../../agent/src/config/index.ts";
import { openDatabase, type AppDatabase } from "../../agent/src/db/database.ts";
import { PortalStateStore, migratePortalStateFromSqlite, type PortalStateOptions } from "../../agent/src/db/portal-state.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";

export type StateHandle = {
  readonly target: string;
  readonly appDb: AppDatabase;
  readonly sessions: SessionStore;
  readonly portalState: PortalStateStore;
};

export type StateDbPoolOptions = PortalStateOptions & {
  portalDb?: BunSqlite;
};

export class StateDbPool {
  readonly #home: () => string;
  readonly #options: StateDbPoolOptions;
  readonly #owned: boolean;
  #current: StateHandle | null = null;
  #opening: { target: string; promise: Promise<StateHandle> } | null = null;

  constructor(home: string | (() => string), options: StateDbPoolOptions = {}, fixed?: AppDatabase) {
    this.#home = typeof home === "function" ? home : () => home;
    this.#options = options;
    this.#owned = !fixed;
    if (fixed) {
      this.#current = {
        target: "<injected>",
        appDb: fixed,
        sessions: new SessionStore(fixed),
        portalState: new PortalStateStore(fixed, options),
      };
    }
  }

  static forDatabase(appDb: AppDatabase, options: PortalStateOptions = {}): StateDbPool {
    return new StateDbPool("", options, appDb);
  }

  target(): string {
    if (!this.#owned && this.#current) return this.#current.target;
    return resolveDatabaseTarget(this.#home());
  }

  async get(): Promise<StateHandle> {
    if (!this.#owned && this.#current) return this.#current;
    const target = this.target();
    if (this.#current?.target === target) return this.#current;
    if (this.#opening?.target === target) return this.#opening.promise;

    const prev = this.#current;
    const promise = (async () => {
      const appDb = await openDatabase(target);
      const sessions = new SessionStore(appDb);
      const portalState = new PortalStateStore(appDb, this.#options);
      if (this.#options.portalDb) {
        try {
          await migratePortalStateFromSqlite(this.#options.portalDb, portalState);
        } catch (error) {
          console.warn("portal: migrating legacy portal.db state failed:", error);
        }
      }
      const handle: StateHandle = { target, appDb, sessions, portalState };
      this.#current = handle;
      if (prev && prev.target !== target) {
        await prev.appDb.close().catch(() => {});
      }
      return handle;
    })().finally(() => {
      if (this.#opening?.target === target) this.#opening = null;
    });

    this.#opening = { target, promise };
    return promise;
  }

  async portalState(): Promise<PortalStateStore> {
    return (await this.get()).portalState;
  }

  async sessions(): Promise<SessionStore> {
    return (await this.get()).sessions;
  }

  async close(): Promise<void> {
    const pending = this.#opening?.promise;
    this.#opening = null;
    if (pending) {
      try {
        await pending;
      } catch {
        // Ignore failed open during shutdown.
      }
    }
    const handle = this.#current;
    this.#current = null;
    if (this.#owned && handle) await handle.appDb.close();
  }
}
