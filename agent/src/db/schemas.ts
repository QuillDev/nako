import type { Generated } from "kysely";
import { z } from "zod";

// Each field declares both its SQL storage and the decoder for rows returned by either driver.
const column = <T extends z.ZodType>(sql: string, read: T) => ({ sql, read });
const columnTypes = {
  textKey: column("TEXT PRIMARY KEY", z.string()),
  text: column("TEXT NOT NULL", z.string()),
  nullableText: column("TEXT", z.string().nullable()),
  real: column("REAL NOT NULL", z.coerce.number()),
  nullableReal: column("REAL", z.coerce.number().nullable()),
  zero: column("INTEGER NOT NULL DEFAULT 0", z.coerce.number()),
  tokens: column("BIGINT NOT NULL DEFAULT 0", z.coerce.number()),
  defaultNullText: column("TEXT", z.string().nullable().default(null)),
  profileName: column("TEXT DEFAULT 'default'", z.string().nullable()),
  defaultZero: column("INTEGER NOT NULL DEFAULT 0", z.coerce.number().default(0)),
  serial: column("SERIAL", z.coerce.number()),
  sessionId: column("TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE", z.string()),
  nullableInteger: column("INTEGER", z.coerce.number().nullable()),
  optionalText: column("TEXT", z.string().nullable().optional()),
  defaultOne: column("INTEGER NOT NULL DEFAULT 1", z.coerce.number()),
  provider: column("TEXT NOT NULL DEFAULT ''", z.string()),
  realZero: column("REAL NOT NULL DEFAULT 0", z.coerce.number()),
  traceId: column("BIGINT NOT NULL REFERENCES turn_traces(id) ON DELETE CASCADE", z.coerce.number()),
  integer: column("INTEGER NOT NULL", z.coerce.number()),
};

type Fields = Record<string, { sql: string; read: z.ZodType }>;
function rowSchema<T extends Fields>(fields: T) {
  const shape = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.read]));
  return z.object(shape as { [K in keyof T]: T[K]["read"] });
}

const tables = {
  sessions: {
    id: columnTypes.textKey,
    source: columnTypes.text,
    user_id: columnTypes.nullableText,
    chat_id: columnTypes.nullableText,
    chat_type: columnTypes.nullableText,
    thread_id: columnTypes.nullableText,
    display_name: columnTypes.nullableText,
    model: columnTypes.nullableText,
    provider: columnTypes.nullableText,
    system_prompt: columnTypes.nullableText,
    parent_session_id: columnTypes.nullableText,
    started_at: columnTypes.real,
    ended_at: columnTypes.nullableReal,
    end_reason: columnTypes.nullableText,
    message_count: columnTypes.zero,
    tool_call_count: columnTypes.zero,
    input_tokens: columnTypes.tokens,
    output_tokens: columnTypes.tokens,
    cache_read_tokens: columnTypes.tokens,
    cache_write_tokens: columnTypes.tokens,
    reasoning_tokens: columnTypes.tokens,
    cwd: columnTypes.nullableText,
    title: columnTypes.nullableText,
    last_activity_at: columnTypes.nullableReal,
    last_activity_description: columnTypes.defaultNullText,
    git_branch: columnTypes.defaultNullText,
    profile_name: columnTypes.profileName,
    archived: columnTypes.zero,
    auto_archived: columnTypes.defaultZero,
    pinned: columnTypes.zero,
    hidden: columnTypes.zero,
  },
  messages: {
    id: columnTypes.serial,
    session_id: columnTypes.sessionId,
    role: columnTypes.text,
    content: columnTypes.nullableText,
    tool_call_id: columnTypes.nullableText,
    tool_calls: columnTypes.nullableText,
    tool_name: columnTypes.nullableText,
    timestamp: columnTypes.real,
    token_count: columnTypes.nullableInteger,
    finish_reason: columnTypes.nullableText,
    reasoning: columnTypes.nullableText,
    reasoning_signature: columnTypes.optionalText,
    prompt_images: columnTypes.optionalText,
    display_kind: columnTypes.optionalText,
    // A user-role row can come from a user, thread, cron, process or agent.
    sender_type: columnTypes.optionalText,
    sender_id: columnTypes.optionalText,
    compacted: columnTypes.zero,
    active: columnTypes.defaultOne,
    observed: columnTypes.defaultZero,
  },
  session_model_usage: {
    session_id: columnTypes.sessionId,
    model: columnTypes.text,
    provider: columnTypes.provider,
    api_call_count: columnTypes.zero,
    input_tokens: columnTypes.tokens,
    output_tokens: columnTypes.tokens,
    cache_read_tokens: columnTypes.tokens,
    cache_write_tokens: columnTypes.tokens,
    reasoning_tokens: columnTypes.tokens,
    estimated_cost_usd: columnTypes.realZero,
    first_seen: columnTypes.nullableReal,
    last_seen: columnTypes.nullableReal,
  },
  kv: {
    key: columnTypes.textKey,
    value: columnTypes.text,
  },
  turn_traces: {
    id: columnTypes.serial,
    session_id: columnTypes.text,
    profile: columnTypes.text,
    source: columnTypes.text,
    started_at: columnTypes.real,
    duration_ms: columnTypes.real,
    outcome: columnTypes.text,
    status: columnTypes.nullableText,
    provider: columnTypes.nullableText,
    model: columnTypes.nullableText,
    rounds: columnTypes.zero,
    history_messages: columnTypes.zero,
    input_tokens: columnTypes.tokens,
    output_tokens: columnTypes.tokens,
    cache_read_tokens: columnTypes.tokens,
    cache_write_tokens: columnTypes.tokens,
    max_loop_lag_ms: columnTypes.realZero,
    version: columnTypes.nullableText,
    error: columnTypes.nullableText,
    started_by: columnTypes.nullableText,
  },
  turn_spans: {
    turn_id: columnTypes.traceId,
    seq: columnTypes.integer,
    round: columnTypes.integer,
    name: columnTypes.text,
    start_ms: columnTypes.real,
    duration_ms: columnTypes.real,
    count: columnTypes.defaultOne,
    max_ms: columnTypes.nullableReal,
    attrs: columnTypes.nullableText,
  },
};

export function createTable(name: keyof typeof tables, kind: "sqlite" | "postgres") {
  const sqlite = kind === "sqlite";
  const serial = sqlite ? "INTEGER PRIMARY KEY AUTOINCREMENT" : "BIGSERIAL PRIMARY KEY";
  const types = { SERIAL: serial, REAL: sqlite ? "REAL" : "DOUBLE PRECISION", BIGINT: sqlite ? "INTEGER" : "BIGINT" };
  const columns: Fields = tables[name];
  const fields = Object.entries(columns).map(([key, field]) => {
    const ddl = field.sql.replace(/^(SERIAL|REAL|BIGINT)\b/, type => types[type as keyof typeof types]);
    return `${key} ${ddl}`;
  });
  if (name === "session_model_usage") fields.push("PRIMARY KEY (session_id, model, provider)");
  if (name === "turn_spans") fields.push("PRIMARY KEY (turn_id, seq)");
  return `CREATE TABLE IF NOT EXISTS ${name} (${fields.join(", ")})`;
}

export const SessionRowSchema = rowSchema(tables.sessions);
export type SessionRow = z.infer<typeof SessionRowSchema>;

export const MessageRowSchema = rowSchema(tables.messages);
export type MessageRow = z.infer<typeof MessageRowSchema>;

export const SessionUsageRowSchema = rowSchema(tables.session_model_usage);
export type SessionUsageRow = z.infer<typeof SessionUsageRowSchema>;

export const KvRowSchema = rowSchema(tables.kv);
export type KvRow = z.infer<typeof KvRowSchema>;

export const TurnTraceRowSchema = rowSchema(tables.turn_traces);
export type TurnTraceRow = z.infer<typeof TurnTraceRowSchema>;

export const TurnSpanRowSchema = rowSchema(tables.turn_spans);
export type TurnSpanRow = z.infer<typeof TurnSpanRowSchema>;

export interface Database {
  sessions: SessionRow;
  messages: Omit<MessageRow, "id"> & { id: Generated<number> };
  portal_cache_usage: { profile_name: string; provider: string; recorded_at: number; input_tokens: number; cache_read_tokens: number };
  session_model_usage: SessionUsageRow;
  kv: KvRow;
  turn_traces: Omit<TurnTraceRow, "id"> & { id: Generated<number> };
  turn_spans: TurnSpanRow;
}
