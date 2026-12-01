import { Database as BunSqlite, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Kysely, PostgresDialect, type RawBuilder, sql, type SqliteDatabase, SqliteDialect } from "kysely";
import { Pool } from "pg";
import type { z } from "zod";
import { createTable, type Database } from "./schemas.ts";
import { backfillMessageSenders } from "./message-senders.ts";

export type DbDialectKind = "sqlite" | "postgres";

export type AppDatabase = {
  readonly kind: DbDialectKind;
  readonly db: Kysely<Database>;
  close: () => Promise<void>;
};

/** Adapt Bun statements to Kysely's SQLite dialect; it owns transactions and connection locking. */
function openSqlite(path: string): SqliteDatabase {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new BunSqlite(path, { create: true });
  if (path !== ":memory:" && existsSync(path)) chmodSync(path, 0o600);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = ON");
  return {
    close: () => db.close(),
    prepare(query) {
      const stmt = db.query(query);
      return {
        reader: stmt.columnNames.length > 0,
        all: args => stmt.all(...args as SQLQueryBindings[]),
        run: args => stmt.run(...args as SQLQueryBindings[]),
        iterate: args => stmt.iterate(...args as SQLQueryBindings[]),
      };
    },
  };
}

// A short-lived sample per reported Portal request. Both engines support these types.
const PORTAL_CACHE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS portal_cache_usage (
    profile_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    recorded_at DOUBLE PRECISION NOT NULL,
    input_tokens BIGINT NOT NULL,
    cache_read_tokens BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_portal_cache_window ON portal_cache_usage(profile_name, recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_portal_cache_expiry ON portal_cache_usage(recorded_at)`,
];

const SQLITE_SEARCH = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, content='messages', content_rowid='id')`,
  `CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.id, COALESCE(new.content, ''));
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, COALESCE(old.content, ''));
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, COALESCE(old.content, ''));
    INSERT INTO messages_fts(rowid, content) VALUES (new.id, COALESCE(new.content, ''));
  END`,
];
const POSTGRES_SEARCH = [
  `CREATE INDEX IF NOT EXISTS idx_messages_fts ON messages USING GIN (to_tsvector('english', COALESCE(content, '')))`,
];

function schemaStatements(kind: DbDialectKind): string[] {
  return [
    ...PORTAL_CACHE_SCHEMA,
    createTable("sessions", kind),
    `CREATE INDEX IF NOT EXISTS idx_sessions_source_activity ON sessions(source, archived, last_activity_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_chat_id ON sessions(source, chat_id)`,
    createTable("messages", kind),
    `CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id)`,
    ...(kind === "sqlite" ? SQLITE_SEARCH : POSTGRES_SEARCH),
    createTable("session_model_usage", kind),
    createTable("kv", kind),
    createTable("turn_traces", kind),
    `CREATE INDEX IF NOT EXISTS idx_turn_traces_started ON turn_traces(started_at)`,
    `CREATE INDEX IF NOT EXISTS idx_turn_traces_session ON turn_traces(session_id, started_at)`,
    createTable("turn_spans", kind),
    `CREATE INDEX IF NOT EXISTS idx_turn_spans_name ON turn_spans(name)`,
  ];
}

export function isPostgresUrl(target: string): boolean {
  return target.startsWith("postgres://") || target.startsWith("postgresql://");
}

const COLUMN_MIGRATIONS = [
  ["sessions", "auto_archived", "INTEGER NOT NULL DEFAULT 0"],
  ["sessions", "last_activity_description", "TEXT"],
  ["sessions", "git_branch", "TEXT"],
  ["messages", "observed", "INTEGER NOT NULL DEFAULT 0"],
  ["messages", "reasoning_signature", "TEXT"],
  ["messages", "prompt_images", "TEXT"],
  ["messages", "display_kind", "TEXT"],
  ["messages", "sender_type", "TEXT"],
  ["messages", "sender_id", "TEXT"],
  ["turn_traces", "started_by", "TEXT"],
] as const;

export async function openDatabase(target: string): Promise<AppDatabase> {
  const kind = isPostgresUrl(target) ? "postgres" : "sqlite";
  const dialect = kind === "postgres"
    ? new PostgresDialect({ pool: new Pool({ connectionString: target }) })
    : new SqliteDialect({ database: openSqlite(target) });
  const db = new Kysely<Database>({ dialect });
  for (const stmt of schemaStatements(kind)) await sql.raw(stmt).execute(db);
  const colsByTable = new Map<string, Set<string>>();
  for (const [table, column, type] of COLUMN_MIGRATIONS) {
    if (kind === "postgres") {
      await sql.raw(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`).execute(db);
      continue;
    }
    let cols = colsByTable.get(table);
    if (!cols) {
      const res = await sql.raw(`PRAGMA table_info(${table})`).execute(db);
      cols = new Set((res.rows as Array<{ name?: string }>).map((r) => String(r.name ?? "")));
      colsByTable.set(table, cols);
    }
    if (!cols.has(column)) {
      await sql.raw(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).execute(db);
      cols.add(column);
    }
  }
  await backfillMessageSenders(db);
  return { kind, db, close: () => db.destroy() };
}

export async function queryRows<T extends z.ZodType>(
  db: Kysely<Database>,
  query: RawBuilder<unknown>,
  schema: T,
): Promise<z.infer<T>[]> {
  const { rows } = await query.execute(db);
  return rows.map((row) => schema.parse(row));
}

export async function queryOne<T extends z.ZodType>(
  db: Kysely<Database>,
  query: RawBuilder<unknown>,
  schema: T,
): Promise<z.infer<T> | null> {
  const { rows } = await query.execute(db);
  const first = rows[0];
  return first === undefined ? null : schema.parse(first);
}
