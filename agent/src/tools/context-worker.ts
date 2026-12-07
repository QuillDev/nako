/** Runs one search_context read off the gateway's thread, so a slow scan can't stall chats. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { ContextChannel } from "./context.ts";
import { escapeDocFtsQuery } from "../docs/index-reader.ts";

declare const self: Worker;

export type ContextJob = {
  /** The SQLite file chats and Slack/Discord traffic are kept in; none means docs only. */
  path?: string;
  /** The local doc store's index; only the owner gets it. */
  docsPath?: string;
  onlyUser?: string;
  query?: string;
  channels: ContextChannel[];
  after?: number;
  before?: number;
  sql?: string;
  params: SQLQueryBindings[];
  limit: number;
  maxCell: number;
};

export type ContextHit = {
  rank: number;
  channel: string;
  at: number | null;
  who: string | null;
  place: string | null;
  place_id: string;
  thread: string | null;
  snippet: string;
  link: string | null;
  id: string;
  detail: string | null;
};

export type ContextReply = { results: ContextHit[] } | { columns: string[]; rows: unknown[][]; truncated: boolean } | { error: string };

const COLUMNS = ["channel", "at", "who", "place", "place_id", "thread", "text", "link", "id", "detail"] as const;
const LIST = COLUMNS.join(", ");

/** A copy of only the chats one person opened or wrote in, so a query can't reach anyone else's. */
function scopedCopy(source: Database, userId: string): Database {
  const copy = new Database(":memory:");
  const tables = source.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('sessions', 'messages', 'platform_events', 'kv')").all() as { name: string; sql: string }[];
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
  if (tables.some((t) => t.name === "kv")) fill("kv", "key LIKE 'gateway-channel:%'", []);
  copy.run("CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id')");
  copy.run("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
  return copy;
}

/** The one row shape every source is read through: the `context` view, plus one view per source keyed by its row id. */
function defineViews(db: Database, history: boolean, docs: boolean): void {
  const parts: string[] = [];
  if (history) {
    // Slack and Discord chats are also in the platform log since logging began; read them from the log alone from then on.
    db.run("CREATE TEMP TABLE logged AS SELECT platform, MIN(at) AS since FROM main.platform_events GROUP BY platform");
    db.run(`CREATE TEMP VIEW context_chat AS
      SELECT m.id AS rid, 'chat' AS channel, m.timestamp AS at,
        CASE WHEN m.role = 'assistant' THEN 'nako' ELSE COALESCE(m.sender_id, s.user_id, 'user') END AS who,
        COALESCE(NULLIF(s.title, ''), NULLIF(s.display_name, ''), s.chat_id, s.id) AS place, s.id AS place_id, NULL AS thread,
        m.content AS text, 'session:' || s.id AS link, 'chat:' || m.id AS id, s.source AS detail
      FROM main.messages m JOIN main.sessions s ON s.id = m.session_id
      WHERE m.role IN ('user', 'assistant') AND COALESCE(m.content, '') <> '' AND COALESCE(m.display_kind, '') <> 'handoff_hidden'
        AND m.timestamp < COALESCE((SELECT since FROM temp.logged l WHERE l.platform = s.source), 1e18)`);
    db.run(`CREATE TEMP VIEW context_event AS
      SELECT e.id AS rid, e.platform AS channel, e.at AS at,
        CASE WHEN e.kind = 'sent' THEN 'nako' ELSE COALESCE(e.user_name, e.user_id) END AS who,
        COALESCE('#' || ltrim(n.value, '#'), e.channel) AS place, e.channel AS place_id, e.thread_id AS thread, e.text AS text,
        e.platform || ':' || e.channel || COALESCE('/' || e.message_id, '') AS link, e.platform || ':' || e.id AS id, e.kind AS detail
      FROM main.platform_events e LEFT JOIN main.kv n ON n.key = 'gateway-channel:' || e.profile || ':' || e.platform || ':' || e.channel
      WHERE e.kind IN ('message', 'sent', 'edited') AND COALESCE(e.text, '') <> ''`);
    parts.push(`SELECT ${LIST} FROM context_chat`, `SELECT ${LIST} FROM context_event`);
  }
  if (docs) {
    db.run(`CREATE TEMP VIEW context_doc AS
      SELECT c.id AS rid, 'doc' AS channel, CAST(unixepoch(d.modified_time) AS REAL) AS at, NULLIF(d.last_modifying_user, '') AS who,
        d.name AS place, d.doc_id AS place_id, c.location AS thread, c.content AS text,
        COALESCE(NULLIF(c.deep_link, ''), d.web_view_link) AS link, 'doc:' || c.id AS id,
        d.doc_type || ' in ' || COALESCE(NULLIF(d.folder_path, ''), d.source) AS detail
      FROM docs.chunks c JOIN docs.docs d ON d.doc_id = c.doc_id WHERE d.trashed = 0`);
    parts.push(`SELECT ${LIST} FROM context_doc`);
  }
  const empty = `SELECT ${COLUMNS.map((c) => `NULL AS ${c}`).join(", ")} WHERE 0`;
  db.run(`CREATE TEMP VIEW context AS ${parts.length ? parts.join(" UNION ALL ") : empty}`);
}

type Row = Omit<ContextHit, "rank"> & { text: string };

/** Each source ranks its own matches; the lists merge by reciprocal rank, so no source's scoring drowns another's. */
function search(db: Database, job: ContextJob, history: boolean, docs: boolean): ContextHit[] {
  const match = escapeDocFtsQuery(job.query ?? "");
  if (!match) return [];
  const per = job.limit;
  const time = "(?2 IS NULL OR v.at >= ?2) AND (?3 IS NULL OR v.at < ?3)";
  const bounds: SQLQueryBindings[] = [match, job.after ?? null, job.before ?? null, per];
  const lists: Row[][] = [];
  if (history && job.channels.includes("chat")) {
    lists.push(db.query(`SELECT v.*, snippet(messages_fts, 0, '<<', '>>', '...', 24) AS snippet
      FROM messages_fts JOIN context_chat v ON v.rid = messages_fts.rowid
      WHERE messages_fts MATCH ?1 AND ${time} ORDER BY bm25(messages_fts) LIMIT ?4`).all(...bounds) as Row[]);
  }
  const platforms = job.channels.filter((c) => c === "slack" || c === "discord");
  if (history && platforms.length > 0) {
    db.run("CREATE VIRTUAL TABLE temp.event_fts USING fts5(text, tokenize='porter unicode61')");
    db.query(`INSERT INTO event_fts(rowid, text) SELECT rid, text FROM context_event WHERE channel IN (${platforms.map(() => "?").join(", ")})`).run(...platforms);
    lists.push(db.query(`SELECT v.*, snippet(event_fts, 0, '<<', '>>', '...', 24) AS snippet
      FROM event_fts JOIN context_event v ON v.rid = event_fts.rowid
      WHERE event_fts MATCH ?1 AND ${time} ORDER BY bm25(event_fts) LIMIT ?4`).all(...bounds) as Row[]);
  }
  if (docs && job.channels.includes("doc")) {
    lists.push(db.query(`SELECT v.*, snippet(chunks_fts, 3, '<<', '>>', '...', 24) AS snippet
      FROM docs.chunks_fts JOIN context_doc v ON v.rid = chunks_fts.rowid
      WHERE chunks_fts MATCH ?1 AND ${time} ORDER BY bm25(chunks_fts, 4.0, 2.0, 3.0, 1.0) LIMIT ?4`).all(...bounds) as Row[]);
  }
  const scored = lists.flatMap((list) => list.map((row, i) => ({ row, score: 1 / (60 + i) })));
  scored.sort((a, b) => b.score - a.score || (b.row.at ?? 0) - (a.row.at ?? 0));
  return scored.slice(0, job.limit).map(({ row }, i) => ({
    rank: i + 1, channel: row.channel, at: row.at, who: row.who, place: row.place, place_id: row.place_id, thread: row.thread,
    snippet: row.snippet, link: row.link, id: row.id, detail: row.detail,
  }));
}

function cell(value: unknown, max: number): unknown {
  if (typeof value !== "string" || value.length <= max) return value instanceof Uint8Array ? `[${value.length} bytes]` : value;
  const half = Math.floor(max / 2);
  return `${value.slice(0, half)}\n[... ${value.length - max} chars cut ...]\n${value.slice(-half)}`;
}

export function runContextJob(job: ContextJob): ContextReply {
  const source = job.path ? new Database(job.path, { readonly: true }) : new Database(":memory:");
  source.run("PRAGMA busy_timeout = 5000");
  const db = job.path && job.onlyUser !== undefined ? scopedCopy(source, job.onlyUser) : source;
  try {
    const history = Boolean(job.path) && db.query("SELECT 1 FROM sqlite_master WHERE name = 'platform_events'").get() !== null;
    if (job.docsPath) db.query("ATTACH DATABASE ? AS docs").run(job.docsPath);
    defineViews(db, history, Boolean(job.docsPath));
    const hits = job.query?.trim() ? search(db, job, history, Boolean(job.docsPath)) : [];
    if (!job.sql) return { results: hits };

    db.run(`CREATE TEMP TABLE hits (rank, ${LIST.replace("text", "snippet")})`);
    const insert = db.prepare(`INSERT INTO hits VALUES (${Array(COLUMNS.length + 1).fill("?").join(", ")})`);
    for (const h of hits) insert.run(h.rank, h.channel, h.at, h.who, h.place, h.place_id, h.thread, h.snippet, h.link, h.id, h.detail);
    db.run("PRAGMA query_only = ON");
    const statement = db.prepare(job.sql);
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

self.addEventListener("message", (event: MessageEvent<ContextJob>) => self.postMessage(runContextJob(event.data), []));
