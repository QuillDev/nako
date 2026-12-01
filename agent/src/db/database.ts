import { Database as BunSqlite, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresDialect,
  type QueryResult,
  type RawBuilder,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from "kysely";
import { Pool } from "pg";
import type { z } from "zod";
import type { Database } from "./schemas.ts";
import { backfillMessageSenders } from "./message-senders.ts";

export type DbDialectKind = "sqlite" | "postgres";

export type AppDatabase = {
  readonly kind: DbDialectKind;
  readonly db: Kysely<Database>;
  close: () => Promise<void>;
};

class BunSqliteConnection implements DatabaseConnection {
  readonly #db: BunSqlite;

  constructor(db: BunSqlite) {
    this.#db = db;
  }

  executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const stmt = this.#db.query(compiledQuery.sql);
    const params = compiledQuery.parameters as SQLQueryBindings[];
    if (stmt.columnNames.length > 0) {
      const rows = stmt.all(...params) as R[];
      return Promise.resolve({ rows });
    }
    const result = stmt.run(...params);
    return Promise.resolve({
      numAffectedRows: BigInt(result.changes),
      insertId: BigInt(result.lastInsertRowid),
      rows: [],
    });
  }

  async *streamQuery<R>(compiledQuery: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
    const stmt = this.#db.query(compiledQuery.sql);
    const params = compiledQuery.parameters as SQLQueryBindings[];
    for (const row of stmt.iterate(...params)) {
      yield { rows: [row as R] };
    }
  }
}

class BunSqliteDriver implements Driver {
  readonly #db: BunSqlite;
  readonly #connection: BunSqliteConnection;
  #lock: Promise<void> = Promise.resolve();
  #releaseLock: (() => void) | null = null;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.#db = new BunSqlite(path, { create: true });
    if (path !== ":memory:" && existsSync(path)) {
      chmodSync(path, 0o600);
    }
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA synchronous = NORMAL");
    this.#db.run("PRAGMA busy_timeout = 5000");
    this.#db.run("PRAGMA foreign_keys = ON");
    this.#connection = new BunSqliteConnection(this.#db);
  }

  init(): Promise<void> {
    return Promise.resolve();
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    const previous = this.#lock;
    let release!: () => void;
    this.#lock = new Promise<void>((res) => {
      release = res;
    });
    await previous;
    this.#releaseLock = release;
    return this.#connection;
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("begin"));
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("commit"));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("rollback"));
  }

  releaseConnection(): Promise<void> {
    const release = this.#releaseLock;
    this.#releaseLock = null;
    release?.();
    return Promise.resolve();
  }

  destroy(): Promise<void> {
    this.#db.close();
    return Promise.resolve();
  }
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
  const sqlite = kind === "sqlite";
  const serial = sqlite ? "INTEGER PRIMARY KEY AUTOINCREMENT" : "BIGSERIAL PRIMARY KEY";
  const real = sqlite ? "REAL" : "DOUBLE PRECISION";
  const bigint = sqlite ? "INTEGER" : "BIGINT";
  return [
    ...PORTAL_CACHE_SCHEMA,
    `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    user_id TEXT,
    chat_id TEXT,
    chat_type TEXT,
    thread_id TEXT,
    display_name TEXT,
    model TEXT,
    provider TEXT,
    system_prompt TEXT,
    parent_session_id TEXT,
    started_at ${real} NOT NULL,
    ended_at ${real},
    end_reason TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens ${bigint} NOT NULL DEFAULT 0,
    output_tokens ${bigint} NOT NULL DEFAULT 0,
    cache_read_tokens ${bigint} NOT NULL DEFAULT 0,
    cache_write_tokens ${bigint} NOT NULL DEFAULT 0,
    reasoning_tokens ${bigint} NOT NULL DEFAULT 0,
    cwd TEXT,
    title TEXT,
    last_activity_at ${real},
    last_activity_description TEXT,
    git_branch TEXT,
    profile_name TEXT DEFAULT 'default',
    archived INTEGER NOT NULL DEFAULT 0,
    auto_archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0
  )`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_source_activity ON sessions(source, archived, last_activity_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_chat_id ON sessions(source, chat_id)`,
    `CREATE TABLE IF NOT EXISTS messages (
    id ${serial},
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT,
    tool_call_id TEXT,
    tool_calls TEXT,
    tool_name TEXT,
    timestamp ${real} NOT NULL,
    token_count INTEGER,
    finish_reason TEXT,
    reasoning TEXT,
    reasoning_signature TEXT,
    prompt_images TEXT,
    display_kind TEXT,
    sender_type TEXT,
    sender_id TEXT,
    compacted INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    observed INTEGER NOT NULL DEFAULT 0
  )`,
    `CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id)`,
    ...(sqlite ? SQLITE_SEARCH : POSTGRES_SEARCH),
    `CREATE TABLE IF NOT EXISTS session_model_usage (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens ${bigint} NOT NULL DEFAULT 0,
    output_tokens ${bigint} NOT NULL DEFAULT 0,
    cache_read_tokens ${bigint} NOT NULL DEFAULT 0,
    cache_write_tokens ${bigint} NOT NULL DEFAULT 0,
    reasoning_tokens ${bigint} NOT NULL DEFAULT 0,
    estimated_cost_usd ${real} NOT NULL DEFAULT 0,
    first_seen ${real},
    last_seen ${real},
    PRIMARY KEY (session_id, model, provider)
  )`,
    `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
    `CREATE TABLE IF NOT EXISTS turn_traces (
    id ${serial},
    session_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    source TEXT NOT NULL,
    started_at ${real} NOT NULL,
    duration_ms ${real} NOT NULL,
    outcome TEXT NOT NULL,
    status TEXT,
    provider TEXT,
    model TEXT,
    rounds INTEGER NOT NULL DEFAULT 0,
    history_messages INTEGER NOT NULL DEFAULT 0,
    input_tokens ${bigint} NOT NULL DEFAULT 0,
    output_tokens ${bigint} NOT NULL DEFAULT 0,
    cache_read_tokens ${bigint} NOT NULL DEFAULT 0,
    cache_write_tokens ${bigint} NOT NULL DEFAULT 0,
    max_loop_lag_ms ${real} NOT NULL DEFAULT 0,
    version TEXT,
    error TEXT
  )`,
    `CREATE INDEX IF NOT EXISTS idx_turn_traces_started ON turn_traces(started_at)`,
    `CREATE INDEX IF NOT EXISTS idx_turn_traces_session ON turn_traces(session_id, started_at)`,
    `CREATE TABLE IF NOT EXISTS turn_spans (
    turn_id ${bigint} NOT NULL REFERENCES turn_traces(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    round INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_ms ${real} NOT NULL,
    duration_ms ${real} NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    max_ms ${real},
    attrs TEXT,
    PRIMARY KEY (turn_id, seq)
  )`,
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
  if (isPostgresUrl(target)) {
    const pool = new Pool({ connectionString: target });
    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
    });
    for (const stmt of schemaStatements("postgres")) {
      await sql.raw(stmt).execute(db);
    }
    for (const [table, column, type] of COLUMN_MIGRATIONS) {
      await sql.raw(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`).execute(db);
    }
    await backfillMessageSenders(db);
    return {
      kind: "postgres",
      db,
      close: async () => {
        await db.destroy();
      },
    };
  }

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new BunSqliteDriver(target),
      createIntrospector: (instance) => new SqliteIntrospector(instance),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });
  for (const stmt of schemaStatements("sqlite")) {
    await sql.raw(stmt).execute(db);
  }
  const colsByTable = new Map<string, Set<string>>();
  for (const [table, column, type] of COLUMN_MIGRATIONS) {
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
  return {
    kind: "sqlite",
    db,
    close: async () => {
      await db.destroy();
    },
  };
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
