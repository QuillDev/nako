/**
 * Copies a Nako home (`~/.nako`) into a nako-bun home (`~/.nako-bun`) without touching the
 * source: files are only read, and SQLite files open read-only (immutable when no writer has a
 * WAL open, so not even a `-shm` file appears). Re-running brings the target up to date:
 * files are copied again, secrets merge by name (newer wins), and sessions upsert by id with
 * their transcript replaced only when the source's changed.
 */
import { constants as sqliteFlags, Database as BunSqlite } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Transaction } from "kysely";
import YAML from "yaml";
import { ensureProfileDirs, getProfileHome, pickActiveConfig, validateProfileName } from "../config/index.ts";
import { ConfigStore } from "../db/config.ts";
import { type AppDatabase, openDatabase } from "../db/database.ts";
import type { Database, SessionRow, SessionUsageRow } from "../db/schemas.ts";
import { SessionStore } from "../db/sessions.ts";
import { Fernet } from "../vault/fernet.ts";
import { SecretsVault } from "../vault/vault.ts";

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DAY_SECONDS = 86_400;
const INSERT_BATCH = 500;

/** Copied as they are; `secret` ones land 0600. */
const PROFILE_FILES: Array<{ path: string; secret?: boolean }> = [
  { path: "SOUL.md" },
  { path: "memories/MEMORY.md" },
  { path: "memories/USER.md" },
  { path: "cron/jobs.json", secret: true },
  { path: "auth.json", secret: true },
  { path: ".env", secret: true },
];
const PROFILE_DIRS: Array<{ path: string; secret?: boolean }> = [
  { path: "skills" },
  { path: "scripts" },
  { path: "cron/output", secret: true },
  { path: "claude-logins", secret: true },
  { path: "mcp-tokens", secret: true },
];

export type MigrateOptions = {
  from: string;
  to: string;
  /** SQLite path or postgres:// URL; `<to>/state.db` by default. */
  db?: string;
  /** Archived sessions are copied when active in the last N days (default 30). */
  days?: number;
  /** Copy every session, archived or not. */
  all?: boolean;
  now?: Date;
  log?: (line: string) => void;
};

export type ProfileReport = {
  profile: string;
  files: string[];
  secrets: number;
  sessions: number;
  transcripts: number;
  messages: number;
  usageRows: number;
};

export type MigrateReport = {
  from: string;
  to: string;
  db: string;
  profiles: ProfileReport[];
};

export function discoverProfiles(from: string): Array<{ name: string; home: string }> {
  const out = [{ name: "default", home: from }];
  const dir = join(from, "profiles");
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && PROFILE_NAME_RE.test(entry.name) && entry.name !== "default") {
      out.push({ name: entry.name, home: join(dir, entry.name) });
    }
  }
  return out;
}

/** Opens a source SQLite file so reading it can't write to, lock out, or add files beside it. */
export function openSourceSqlite(path: string): BunSqlite {
  const uri = `file:${path.replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
  // A live writer keeps its -wal and -shm; read through them. With none, the file is the whole
  // database, and `immutable` reads it without creating either.
  const mode = existsSync(`${path}-wal`) ? "mode=ro" : "immutable=1";
  const db = new BunSqlite(`${uri}?${mode}`, sqliteFlags.SQLITE_OPEN_READONLY | sqliteFlags.SQLITE_OPEN_URI);
  db.run("PRAGMA query_only = ON");
  return db;
}

function writeAtomic(path: string, data: Buffer | string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.migrate-tmp`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function copyFile(src: string, dst: string, secret: boolean): void {
  const mode = secret ? 0o600 : statSync(src).mode & 0o777;
  writeAtomic(dst, readFileSync(src), mode);
}

function copyTree(src: string, dst: string, secret: boolean, copied: string[], rel: string): void {
  mkdirSync(dst, { recursive: true, mode: 0o700 });
  if (secret) chmodSync(dst, 0o700);
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    const name = `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      const link = readlinkSync(from);
      if (existsSync(to) || isLink(to)) rmSync(to, { recursive: true, force: true });
      symlinkSync(link, to);
      copied.push(name);
    } else if (entry.isDirectory()) {
      copyTree(from, to, secret, copied, name);
    } else if (entry.isFile()) {
      copyFile(from, to, secret);
      copied.push(name);
    }
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

type SecretRow = { name: string; value: Uint8Array; note: string; origin: string; created_at: number; updated_at: number };

/** Merges the source vault into the target's: a name missing there, or newer here, is written. */
function migrateVault(srcHome: string, dstHome: string): number {
  const srcDir = join(srcHome, "agent-secrets");
  const srcDb = join(srcDir, "vault.db");
  const srcKeyPath = join(srcDir, "vault.key");
  if (!existsSync(srcDb) || !existsSync(srcKeyPath)) return 0;
  const dstDir = join(dstHome, "agent-secrets");
  const dstKeyPath = join(dstDir, "vault.key");
  const srcKey = readFileSync(srcKeyPath);
  if (!existsSync(dstKeyPath) || !existsSync(join(dstDir, "vault.db"))) {
    // A fresh target vault takes the source's key, so its values copy as they are.
    writeAtomic(dstKeyPath, srcKey, 0o600);
  }
  // Creates the target vault (schema, modes) the way the runtime opens it.
  new SecretsVault(dstHome).close();
  const dstKey = readFileSync(dstKeyPath);
  const sameKey = srcKey.toString("ascii").trim() === dstKey.toString("ascii").trim();
  const srcFernet = new Fernet(srcKey);
  const dstFernet = new Fernet(dstKey);

  const source = openSourceSqlite(srcDb);
  const target = new BunSqlite(join(dstDir, "vault.db"));
  let written = 0;
  try {
    const rows = source.query<SecretRow, []>("SELECT name, value, note, origin, created_at, updated_at FROM secrets").all();
    const existing = new Map(
      target.query<{ name: string; updated_at: number }, []>("SELECT name, updated_at FROM secrets").all().map((r) => [r.name, r.updated_at]),
    );
    const upsert = target.query(
      `INSERT INTO secrets (name, value, note, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, note = excluded.note, origin = excluded.origin,
         created_at = excluded.created_at, updated_at = excluded.updated_at`,
    );
    target.transaction(() => {
      for (const row of rows) {
        const have = existing.get(row.name);
        if (have !== undefined && have >= row.updated_at) continue;
        const value = sameKey ? Buffer.from(row.value) : dstFernet.encrypt(srcFernet.decrypt(Buffer.from(row.value)));
        upsert.run(row.name, value, row.note, row.origin, row.created_at, row.updated_at);
        written += 1;
      }
    })();
  } finally {
    source.close();
    target.close();
  }
  chmodSync(join(dstDir, "vault.db"), 0o600);
  const revision = join(srcDir, "revision");
  if (existsSync(revision)) copyFile(revision, join(dstDir, "revision"), true);
  if (written > 0 && !existsSync(revision)) writeAtomic(join(dstDir, "revision"), `${Date.now() / 1000}\n`, 0o600);
  return written;
}

type SourceColumns = { sessions: Set<string>; messages: Set<string>; usage: Set<string> };

function columnsOf(db: BunSqlite, table: string): Set<string> {
  return new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((r) => r.name));
}

function pick(columns: Set<string>, name: string, fallback: string): string {
  return columns.has(name) ? `"${name}"` : fallback;
}

function sessionSelect(cols: Set<string>): string {
  const text = (name: string) => `${pick(cols, name, "NULL")} AS ${name}`;
  const num = (name: string) => `COALESCE(${pick(cols, name, "0")}, 0) AS ${name}`;
  const provider = cols.has("provider")
    ? cols.has("billing_provider")
      ? "COALESCE(provider, billing_provider)"
      : "provider"
    : pick(cols, "billing_provider", "NULL");
  return [
    "id",
    `COALESCE(${pick(cols, "source", "NULL")}, 'cli') AS source`,
    text("user_id"),
    text("chat_id"),
    text("chat_type"),
    text("thread_id"),
    text("display_name"),
    text("model"),
    `${provider} AS provider`,
    text("system_prompt"),
    text("parent_session_id"),
    `COALESCE(${pick(cols, "started_at", "NULL")}, 0) AS started_at`,
    text("ended_at"),
    text("end_reason"),
    num("message_count"),
    num("tool_call_count"),
    num("input_tokens"),
    num("output_tokens"),
    num("cache_read_tokens"),
    num("cache_write_tokens"),
    num("reasoning_tokens"),
    text("cwd"),
    text("title"),
    text("last_activity_at"),
    text("last_activity_description"),
    text("git_branch"),
    num("archived"),
    num("auto_archived"),
    num("pinned"),
    num("hidden"),
  ].join(", ");
}

type SourceSession = Omit<SessionRow, "profile_name">;

type SourceMessage = {
  role: string;
  content: unknown;
  tool_call_id: string | null;
  tool_calls: unknown;
  tool_name: string | null;
  timestamp: number | null;
  token_count: number | null;
  finish_reason: string | null;
  reasoning: unknown;
  reasoning_signature: string | null;
  prompt_images: string | null;
  compacted: number;
  active: number;
  observed: number;
};

function messageSelect(cols: Set<string>): string {
  const reasoning = cols.has("reasoning")
    ? cols.has("reasoning_content")
      ? "COALESCE(reasoning, reasoning_content)"
      : "reasoning"
    : pick(cols, "reasoning_content", "NULL");
  return [
    "role",
    pick(cols, "content", "NULL") + " AS content",
    pick(cols, "tool_call_id", "NULL") + " AS tool_call_id",
    pick(cols, "tool_calls", "NULL") + " AS tool_calls",
    pick(cols, "tool_name", "NULL") + " AS tool_name",
    pick(cols, "timestamp", "NULL") + " AS timestamp",
    pick(cols, "token_count", "NULL") + " AS token_count",
    pick(cols, "finish_reason", "NULL") + " AS finish_reason",
    `${reasoning} AS reasoning`,
    pick(cols, "reasoning_signature", "NULL") + " AS reasoning_signature",
    pick(cols, "prompt_images", "NULL") + " AS prompt_images",
    `COALESCE(${pick(cols, "compacted", "0")}, 0) AS compacted`,
    `COALESCE(${pick(cols, "active", "1")}, 1) AS active`,
    `COALESCE(${pick(cols, "observed", "0")}, 0) AS observed`,
  ].join(", ");
}

function asText(value: unknown, postgres: boolean): string | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value : value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value);
  // Postgres text can't hold NUL; tool output sometimes does.
  return postgres ? text.replaceAll("\u0000", "") : text;
}

async function migrateSessions(
  srcHome: string,
  profile: string,
  target: AppDatabase,
  options: { all: boolean; since: number },
  report: ProfileReport,
): Promise<void> {
  const statePath = join(srcHome, "state.db");
  if (!existsSync(statePath)) return;
  const source = openSourceSqlite(statePath);
  const postgres = target.kind === "postgres";
  try {
    const cols: SourceColumns = {
      sessions: columnsOf(source, "sessions"),
      messages: columnsOf(source, "messages"),
      usage: columnsOf(source, "session_model_usage"),
    };
    if (cols.sessions.size === 0) return;
    const activity = `COALESCE(${pick(cols.sessions, "last_activity_at", "NULL")}, ${pick(cols.sessions, "started_at", "0")}, 0)`;
    const where = options.all ? "1=1" : `(COALESCE(${pick(cols.sessions, "archived", "0")}, 0) = 0 OR ${activity} >= ?)`;
    const sessions = source
      .query<SourceSession, [number] | []>(`SELECT ${sessionSelect(cols.sessions)} FROM sessions WHERE ${where} ORDER BY ${activity}`)
      .all(...((options.all ? [] : [options.since]) as []));

    const messageQuery = source.query<SourceMessage, [string]>(
      `SELECT ${messageSelect(cols.messages)} FROM messages WHERE session_id = ? ORDER BY id`,
    );
    const activeSum = cols.messages.has("active") ? "COALESCE(SUM(COALESCE(active, 1)), 0)" : "COUNT(*)";
    const fingerprintQuery = source.query<{ n: number; last: number; live: number }, [string]>(
      `SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS last, ${activeSum} AS live FROM messages WHERE session_id = ?`,
    );
    const usageProvider = cols.usage.has("provider") ? "provider" : pick(cols.usage, "billing_provider", "''");
    const sum = (name: string) => `COALESCE(SUM(${pick(cols.usage, name, "0")}), 0) AS ${name}`;
    const usageQuery =
      cols.usage.size === 0
        ? null
        : source.query<SessionUsageRow, [string]>(
            `SELECT session_id, model, COALESCE(${usageProvider}, '') AS provider, ${sum("api_call_count")}, ${sum("input_tokens")},
               ${sum("output_tokens")}, ${sum("cache_read_tokens")}, ${sum("cache_write_tokens")}, ${sum("reasoning_tokens")},
               ${sum("estimated_cost_usd")}, MIN(${pick(cols.usage, "first_seen", "NULL")}) AS first_seen,
               MAX(${pick(cols.usage, "last_seen", "NULL")}) AS last_seen
             FROM session_model_usage WHERE session_id = ? AND model IS NOT NULL GROUP BY session_id, model, COALESCE(${usageProvider}, '')`,
          );

    for (const src of sessions) {
      const row: SessionRow = {
        ...src,
        source: asText(src.source, postgres) ?? "cli",
        title: asText(src.title, postgres),
        system_prompt: asText(src.system_prompt, postgres),
        display_name: asText(src.display_name, postgres),
        started_at: Number(src.started_at) || 0,
        ended_at: src.ended_at === null ? null : Number(src.ended_at),
        last_activity_at: src.last_activity_at === null ? null : Number(src.last_activity_at),
        profile_name: profile,
      };
      const fp = fingerprintQuery.get(src.id)!;
      const fingerprint = `${fp.n}:${fp.last}:${fp.live}`;
      const usage = usageQuery?.all(src.id) ?? [];

      await target.db.transaction().execute(async (trx) => {
        const { id: _id, ...update } = row;
        await trx.insertInto("sessions").values(row).onConflict((oc) => oc.column("id").doUpdateSet(update)).execute();

        const key = `migrate:messages:${src.id}`;
        const seen = await trx.selectFrom("kv").select("value").where("key", "=", key).executeTakeFirst();
        if (seen?.value !== fingerprint) {
          await trx.deleteFrom("messages").where("session_id", "=", src.id).execute();
          const messages = messageQuery.all(src.id);
          for (let i = 0; i < messages.length; i += INSERT_BATCH) {
            await trx
              .insertInto("messages")
              .values(
                messages.slice(i, i + INSERT_BATCH).map((m) => ({
                  session_id: src.id,
                  role: m.role,
                  content: asText(m.content, postgres),
                  tool_call_id: m.tool_call_id,
                  tool_calls: asText(m.tool_calls, postgres),
                  tool_name: m.tool_name,
                  timestamp: Number(m.timestamp ?? row.started_at) || 0,
                  token_count: m.token_count,
                  finish_reason: m.finish_reason,
                  reasoning: asText(m.reasoning, postgres),
                  reasoning_signature: m.reasoning_signature,
                  prompt_images: m.prompt_images,
                  compacted: Number(m.compacted) || 0,
                  active: Number(m.active),
                  observed: Number(m.observed) || 0,
                })),
              )
              .execute();
          }
          await upsertKv(trx, key, fingerprint);
          report.transcripts += 1;
          report.messages += messages.length;
        }

        await trx.deleteFrom("session_model_usage").where("session_id", "=", src.id).execute();
        if (usage.length > 0) {
          await trx
            .insertInto("session_model_usage")
            .values(usage.map((u) => ({ ...u, first_seen: u.first_seen ?? null, last_seen: u.last_seen ?? null })))
            .execute();
        }
      });
      report.sessions += 1;
      report.usageRows += usage.length;
    }
  } finally {
    source.close();
  }
}

async function upsertKv(trx: Transaction<Database>, key: string, value: string): Promise<void> {
  await trx
    .insertInto("kv")
    .values({ key, value })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
    .execute();
}

export async function migrate(options: MigrateOptions): Promise<MigrateReport> {
  const from = resolve(options.from);
  const to = resolve(options.to);
  if (from === to) throw new Error("The source and target homes are the same directory");
  if (!existsSync(from) || !statSync(from).isDirectory()) throw new Error(`${from} isn't a directory`);
  const log = options.log ?? (() => {});
  const now = options.now ?? new Date();
  const since = now.getTime() / 1000 - (options.days ?? 30) * DAY_SECONDS;
  const dbTarget = options.db ?? join(to, "state.db");

  mkdirSync(to, { recursive: true, mode: 0o700 });
  const target = await openDatabase(dbTarget);
  const configStore = new ConfigStore(new SessionStore(target));
  const reports: ProfileReport[] = [];
  try {
    for (const { name, home } of discoverProfiles(from)) {
      const profile = validateProfileName(name);
      const dstHome = getProfileHome(profile, to);
      ensureProfileDirs(dstHome);
      const report: ProfileReport = { profile, files: [], secrets: 0, sessions: 0, transcripts: 0, messages: 0, usageRows: 0 };

      for (const file of PROFILE_FILES) {
        const src = join(home, file.path);
        if (existsSync(src) && statSync(src).isFile()) {
          copyFile(src, join(dstHome, file.path), file.secret ?? false);
          report.files.push(file.path);
        }
      }
      const cfgPath = join(home, "config.yaml");
      if (existsSync(cfgPath) && statSync(cfgPath).isFile()) {
        const parsed = YAML.parse(readFileSync(cfgPath, "utf8")) as unknown;
        await configStore.set(profile, pickActiveConfig(parsed));
      }
      for (const dir of PROFILE_DIRS) {
        const src = join(home, dir.path);
        if (existsSync(src) && statSync(src).isDirectory()) {
          copyTree(src, join(dstHome, dir.path), dir.secret ?? false, report.files, dir.path);
        }
      }
      report.secrets = migrateVault(home, dstHome);
      await migrateSessions(home, profile, target, { all: options.all ?? false, since }, report);
      log(
        `${profile}: ${report.files.length} files, ${report.secrets} secrets, ${report.sessions} sessions ` +
          `(${report.transcripts} transcripts, ${report.messages} messages copied)`,
      );
      reports.push(report);
    }
  } finally {
    await target.close();
  }
  return { from, to, db: dbTarget, profiles: reports };
}

/** Postgres passwords stay out of what migrate prints. */
export function describeTarget(target: string): string {
  return target.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:***@");
}
