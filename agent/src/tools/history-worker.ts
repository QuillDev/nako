/** Runs one read-only history query off the gateway's thread, so a slow scan can't stall chats. */
import { Database, type SQLQueryBindings } from "bun:sqlite";

declare const self: Worker;

export type HistoryJob = { path: string; query: string; params: SQLQueryBindings[]; limit: number; maxCell: number; onlyUser?: string };
export type HistoryReply = { columns: string[]; rows: unknown[][]; truncated: boolean } | { error: string };

/** A copy of only the chats one person opened or wrote in, so a query can't reach anyone else's. */
function scopedCopy(source: Database, userId: string): Database {
  const copy = new Database(":memory:");
  const tables = source.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('sessions', 'messages', 'platform_events')").all() as { name: string; sql: string }[];
  for (const table of tables) copy.run(table.sql);
  const ids = (source.query(
    "SELECT id FROM sessions WHERE user_id = ?1 UNION SELECT DISTINCT session_id FROM messages WHERE sender_type = 'user' AND sender_id = ?1",
  ).all(userId) as { id: string }[]).map((r) => r.id);
  const marks = ids.map(() => "?").join(", ");
  const fill = (table: string, where: string, params: SQLQueryBindings[]) => {
    const rows = source.query(`SELECT * FROM ${table} WHERE ${where}`).all(...params) as Record<string, SQLQueryBindings>[];
    if (rows.length === 0) return;
    const columns = Object.keys(rows[0]!);
    const insert = copy.prepare(`INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    copy.transaction(() => { for (const row of rows) insert.run(...columns.map((c) => row[c]!)); })();
  };
  if (ids.length > 0) {
    fill("sessions", `id IN (${marks})`, ids);
    fill("messages", `session_id IN (${marks})`, ids);
  }
  // Slack and Discord traffic: what they sent, plus everything in the DMs and threads they talk to Nako in.
  if (tables.some((t) => t.name === "platform_events")) {
    const chats = ids.length ? source.query(`SELECT chat_type, chat_id FROM sessions WHERE id IN (${marks}) AND source IN ('slack', 'discord')`).all(...ids) as { chat_type: string | null; chat_id: string | null }[] : [];
    const clauses = ["user_id = ?"];
    const params: SQLQueryBindings[] = [userId];
    for (const chat of chats) {
      const [channel, thread] = (chat.chat_id ?? "").split(":");
      if (!channel) continue;
      if (thread) {
        clauses.push("(channel = ? AND (thread_id = ? OR message_id = ?))");
        params.push(channel, thread, thread);
      } else if (chat.chat_type === "dm") {
        clauses.push("channel = ?");
        params.push(channel);
      }
    }
    fill("platform_events", clauses.join(" OR "), params);
  }
  copy.run("CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id')");
  copy.run("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
  return copy;
}

function cell(value: unknown, max: number): unknown {
  if (typeof value !== "string" || value.length <= max) return value instanceof Uint8Array ? `[${value.length} bytes]` : value;
  const half = Math.floor(max / 2);
  return `${value.slice(0, half)}\n[... ${value.length - max} chars cut ...]\n${value.slice(-half)}`;
}

export function runHistoryJob(job: HistoryJob): HistoryReply {
  const source = new Database(job.path, { readonly: true });
  source.run("PRAGMA busy_timeout = 5000");
  const db = job.onlyUser === undefined ? source : scopedCopy(source, job.onlyUser);
  try {
    const statement = db.prepare(job.query);
    const rows: unknown[][] = [];
    let truncated = false;
    for (const row of statement.iterate(...job.params) as Iterable<Record<string, unknown>>) {
      if (rows.length === job.limit) {
        truncated = true;
        break;
      }
      rows.push(Object.values(row).map((v) => cell(v, job.maxCell)));
    }
    return { columns: statement.columnNames, rows, truncated };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (db !== source) db.close();
    source.close();
  }
}

self.addEventListener("message", (event: MessageEvent<HistoryJob>) => self.postMessage(runHistoryJob(event.data), []));
