// The portal's local auth and device state: passkeys, sign-in sessions, setup links, push subscriptions, settings, and inbox.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const LOGIN_TTL = 30 * 24 * 3600;
export const LOGIN_RENEW_INTERVAL = 5 * 60;
export const SETUP_TTL = 3600;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS credentials (
    id BLOB PRIMARY KEY,
    cose_key BLOB NOT NULL,
    sign_count INTEGER NOT NULL,
    label TEXT NOT NULL,
    created_at REAL NOT NULL,
    last_used_at REAL
);
CREATE TABLE IF NOT EXISTS logins (
    token_hash TEXT PRIMARY KEY,
    credential_id BLOB NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS setup_links (
    token_hash TEXT PRIMARY KEY,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    keys_json TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logins_credential ON logins(credential_id);
`;

export type InboxRow = { id: number; chat: string; text: string; created_at: number };
export type Credential = { id: Uint8Array; cose_key: Uint8Array; sign_count: number; label: string };
export type CredentialRow = { id: Uint8Array; label: string; created_at: number; last_used_at: number | null };

export type StoreOptions = {
  clock?: () => number;
  tokenUrlsafe?: (nbytes: number) => string;
  tokenHex?: (nbytes: number) => string;
};

type Row = unknown[];

const sha256 = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const inboxRow = (r: Row): InboxRow => ({ id: r[0] as number, chat: r[1] as string, text: r[2] as string, created_at: r[3] as number });

export class Store {
  readonly db: Database;
  readonly clock: () => number;
  private readonly tokenUrlsafe: (nbytes: number) => string;

  constructor(readonly path: string, options: StoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.tokenUrlsafe = options.tokenUrlsafe ?? ((n) => randomBytes(n).toString("base64url"));
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o700);
    this.db = new Database(path, { create: true });
    chmodSync(path, 0o600);
    this.db.run("PRAGMA busy_timeout=10000");
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private run(sql: string, args: SQLQueryBindings[] = []): Row[] {
    return this.db.query(sql).values(...args) as Row[];
  }

  private changes(sql: string, args: SQLQueryBindings[]): { changes: number; lastInsertRowid: number } {
    const result = this.db.run(sql, args);
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
  }

  private tx<T>(body: () => T): T {
    this.run("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = body();
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK");
      throw error;
    }
    this.run("COMMIT");
    return result;
  }

  // Passkeys

  hasCredentials(): boolean {
    return this.run("SELECT 1 FROM credentials LIMIT 1").length > 0;
  }

  addCredential(credentialId: Uint8Array, coseKey: Uint8Array, signCount: number, label: string): void {
    this.run("INSERT INTO credentials (id, cose_key, sign_count, label, created_at) VALUES (?, ?, ?, ?, ?)", [
      credentialId, coseKey, signCount, label, this.clock(),
    ]);
  }

  credential(credentialId: Uint8Array): Credential | null {
    const rows = this.run("SELECT id, cose_key, sign_count, label FROM credentials WHERE id=?", [credentialId]);
    if (!rows.length) return null;
    const [id, key, count, label] = rows[0]!;
    return { id: id as Uint8Array, cose_key: key as Uint8Array, sign_count: count as number, label: label as string };
  }

  credentials(): CredentialRow[] {
    return this.run("SELECT id, label, created_at, last_used_at FROM credentials ORDER BY created_at").map((r) => ({
      id: r[0] as Uint8Array, label: r[1] as string, created_at: r[2] as number, last_used_at: r[3] as number | null,
    }));
  }

  usedCredential(credentialId: Uint8Array, signCount: number): void {
    this.run("UPDATE credentials SET sign_count=?, last_used_at=? WHERE id=?", [signCount, this.clock(), credentialId]);
  }

  removeCredential(credentialId: Uint8Array): void {
    this.tx(() => {
      this.run("DELETE FROM credentials WHERE id=?", [credentialId]);
      this.run("DELETE FROM logins WHERE credential_id=?", [credentialId]);
    });
  }

  // Sign-in sessions

  startLogin(credentialId: Uint8Array): string {
    const token = this.tokenUrlsafe(32);
    const now = this.clock();
    this.tx(() => {
      this.run("DELETE FROM logins WHERE expires_at<?", [now]);
      this.run("INSERT INTO logins (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
        sha256(token), credentialId, now, now + LOGIN_TTL,
      ]);
    });
    return token;
  }

  login(token: string | null | undefined): Uint8Array | null {
    if (!token) return null;
    const now = this.clock();
    const rows = this.run(
      "SELECT l.credential_id, l.expires_at FROM logins l JOIN credentials c ON c.id=l.credential_id WHERE l.token_hash=?",
      [sha256(token)],
    );
    if (!rows.length || (rows[0]![1] as number) < now) return null;
    const credentialId = rows[0]![0] as Uint8Array;
    if ((rows[0]![1] as number) <= now + LOGIN_TTL - LOGIN_RENEW_INTERVAL) {
      this.run("UPDATE logins SET expires_at=? WHERE token_hash=?", [now + LOGIN_TTL, sha256(token)]);
    }
    return credentialId;
  }

  endLogin(token: string | null | undefined): void {
    if (token) this.run("DELETE FROM logins WHERE token_hash=?", [sha256(token)]);
  }

  // Setup links

  newSetupLink(): string {
    const token = this.tokenUrlsafe(32);
    const now = this.clock();
    this.tx(() => {
      this.run("DELETE FROM setup_links WHERE expires_at<?", [now]);
      this.run("INSERT INTO setup_links (token_hash, expires_at) VALUES (?, ?)", [sha256(token), now + SETUP_TTL]);
    });
    return token;
  }

  setupLinkValid(token: string | null | undefined): boolean {
    if (!token) return false;
    const rows = this.run("SELECT expires_at FROM setup_links WHERE token_hash=?", [sha256(token)]);
    return rows.length > 0 && (rows[0]![0] as number) >= this.clock();
  }

  useSetupLink(token: string): boolean {
    const hash = sha256(token);
    return this.changes("DELETE FROM setup_links WHERE token_hash=? AND expires_at>=?", [hash, this.clock()]).changes === 1;
  }

  // Small settings

  meta(key: string, fallback: unknown = null): unknown {
    const rows = this.run("SELECT value FROM meta WHERE key=?", [key]);
    return rows.length ? JSON.parse(rows[0]![0] as string) : fallback;
  }

  setMeta(key: string, value: unknown): void {
    this.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
  }

  // Push subscriptions

  addPush(endpoint: string, keys: unknown): void {
    this.run("INSERT OR REPLACE INTO push_subscriptions (endpoint, keys_json, created_at) VALUES (?, ?, ?)", [
      endpoint, JSON.stringify(keys), this.clock(),
    ]);
  }

  pushes(): Array<{ endpoint: string; keys: unknown }> {
    return this.run("SELECT endpoint, keys_json FROM push_subscriptions").map((r) => ({
      endpoint: r[0] as string, keys: JSON.parse(r[1] as string),
    }));
  }

  removePush(endpoint: string): void {
    this.run("DELETE FROM push_subscriptions WHERE endpoint=?", [endpoint]);
  }

  // Inbox

  deliver(chat: string, text: string): number {
    return this.changes("INSERT INTO inbox (chat, text, created_at) VALUES (?, ?, ?)", [chat, text, this.clock()]).lastInsertRowid;
  }

  inbox(limit = 200): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox ORDER BY id DESC LIMIT ?", [limit]).map(inboxRow);
  }

  inboxAfter(cursor = 0, limit = 50): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox WHERE id>? ORDER BY id ASC LIMIT ?", [cursor, limit]).map(inboxRow);
  }
}
