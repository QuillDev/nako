import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type DocSearchDeps = {
  profileHome: string;
  env?: Record<string, string | undefined>;
};

const FTS_OPERATORS = new Set(["OR", "AND", "NOT"]);

/** Turn user text into a safe SQLite FTS5 MATCH expression (only uppercase AND/OR/NOT act as operators). */
export function escapeDocFtsQuery(query: string): string {
  const parts = query.trim().match(/"[^"]+"|\S+/g) ?? [];
  const tokens: string[] = [];
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx]!;
    const quoted = part.startsWith('"') && part.endsWith('"') && part.length >= 2;
    const raw = (quoted ? part.slice(1, -1) : part.replace(/^"+|"+$/g, "")).trim();
    if (!raw) continue;
    if (!quoted && FTS_OPERATORS.has(raw)) {
      if (tokens.length > 0 && idx + 1 < parts.length && !FTS_OPERATORS.has(tokens.at(-1)!)) {
        tokens.push(raw);
      }
      continue;
    }
    tokens.push(`"${raw.replaceAll('"', '""')}"`);
  }
  while (tokens.length > 0 && FTS_OPERATORS.has(tokens[0]!)) tokens.shift();
  while (tokens.length > 0 && FTS_OPERATORS.has(tokens.at(-1)!)) tokens.pop();
  return tokens.join(" ");
}

function readGitHeadCommit(repoDir: string): string {
  try {
    const headPath = join(repoDir, ".git", "HEAD");
    if (!existsSync(headPath)) return "";
    const head = readFileSync(headPath, "utf8").trim();
    if (!head.startsWith("ref:")) return head;
    const refRel = head.slice(4).trim();
    const refPath = join(repoDir, ".git", refRel);
    if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim();
    const packedPath = join(repoDir, ".git", "packed-refs");
    if (!existsSync(packedPath)) return "";
    for (const line of readFileSync(packedPath, "utf8").split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, name] = line.trim().split(/\s+/);
      if (name === refRel && sha) return sha;
    }
    return "";
  } catch {
    return "";
  }
}

function openSearchLog(storeRoot: string): Database {
  mkdirSync(storeRoot, { recursive: true });
  const db = new Database(join(storeRoot, "search_log.sqlite"));
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA busy_timeout=5000");
  db.run(`
    CREATE TABLE IF NOT EXISTS search_events (
      search_id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      query TEXT NOT NULL,
      filters_json TEXT NOT NULL,
      retriever TEXT NOT NULL,
      index_commit TEXT NOT NULL,
      latency_ms REAL NOT NULL,
      results_json TEXT NOT NULL,
      caller TEXT NOT NULL DEFAULT 'native_tool'
    );
    CREATE TABLE IF NOT EXISTS search_judgments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      search_id TEXT,
      timestamp TEXT NOT NULL,
      query TEXT NOT NULL,
      outcome TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      chunk_location TEXT NOT NULL DEFAULT '',
      how_found TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      index_commit TEXT NOT NULL DEFAULT ''
    );
  `);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(search_judgments)").all();
  if (!cols.some((c) => c.name === "index_commit")) {
    db.run("ALTER TABLE search_judgments ADD COLUMN index_commit TEXT NOT NULL DEFAULT ''");
  }
  return db;
}

export function resolveStoreRoot(deps: DocSearchDeps): string {
  const override = deps.env?.NAKO_DOC_STORE ?? process.env.NAKO_DOC_STORE;
  return override?.trim() ? override.trim() : join(deps.profileHome, "doc-store");
}

/** Records whether a doc search found the right doc, stamped with the store's commit so the search can be replayed. */
export function logDocOutcome(
  deps: DocSearchDeps,
  args: { outcome: "hit" | "miss"; doc_id: string; query?: string; how_found?: string; notes?: string },
) {
  const storeRoot = resolveStoreRoot(deps);
  const logDb = openSearchLog(storeRoot);
  try {
    const indexCommit = readGitHeadCommit(join(storeRoot, "repo"));
    const query = args.query?.trim() ?? "";
    const res = logDb
      .query(
        "INSERT INTO search_judgments(search_id, timestamp, query, outcome, doc_id, chunk_location, how_found, notes, index_commit) VALUES (NULL, ?, ?, ?, ?, '', ?, ?, ?)",
      )
      .run(new Date().toISOString(), query, args.outcome, args.doc_id, args.how_found ?? "", args.notes ?? "", indexCommit);
    return { recorded: true, id: Number(res.lastInsertRowid), query, outcome: args.outcome, doc_id: args.doc_id, index_commit: indexCommit };
  } finally {
    logDb.close();
  }
}

/** One cached doc with its metadata and first `limit` chunks. */
export function readDoc(deps: DocSearchDeps, docId: string, limit: number) {
  const storeRoot = resolveStoreRoot(deps);
  const indexPath = join(storeRoot, "index.sqlite");
  if (!existsSync(indexPath)) return { error: `Local document cache index not initialized at ${indexPath}. Run nako docs sync first.` };
  const db = new Database(indexPath, { readonly: true });
  db.run("PRAGMA busy_timeout=5000");
  try {
    return readCachedDoc(db, join(storeRoot, "repo"), docId, limit);
  } finally {
    db.close();
  }
}

function readCachedDoc(db: Database, repoDir: string, docId: string, limit: number) {
  const doc = db.query<Record<string, unknown>, [string]>("SELECT * FROM docs WHERE doc_id = ?").get(docId);
  if (!doc) return { error: `No cached document ${docId}` };
  const totalRow = db.query<{ total: number }, [string]>("SELECT COUNT(*) AS total FROM chunks WHERE doc_id = ?").get(docId);
  const totalChunks = Number(totalRow?.total ?? 0);
  const chunks = db
    .query<{ chunk_index: number; location: string; deep_link: string; content: string }, [string, number]>(
      "SELECT chunk_index, location, deep_link, content FROM chunks WHERE doc_id = ? ORDER BY chunk_index ASC LIMIT ?",
    )
    .all(docId, limit);
  return {
    doc: {
      doc_id: doc.doc_id,
      name: doc.name,
      source: doc.source,
      account: doc.account,
      remote_id: doc.remote_id,
      doc_type: doc.doc_type,
      folder_path: doc.folder_path,
      modified_time: doc.modified_time,
      version: doc.version,
      head_revision_id: doc.head_revision_id,
      base_commit: doc.base_commit,
      web_view_link: doc.web_view_link,
      local_path: join(repoDir, String(doc.local_path ?? "")),
      trashed: Boolean(doc.trashed),
      last_synced_at: doc.last_synced_at,
    },
    chunks,
    total_chunks: totalChunks,
    has_more: chunks.length < totalChunks,
  };
}
