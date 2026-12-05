import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "./registry.ts";

export type DocSearchDeps = {
  profileHome: string;
  env?: Record<string, string | undefined>;
};

const DOC_TYPES = ["doc", "sheet", "pdf", "csv", "text", "erp_context", "other"] as const;
const DOC_SOURCES = ["gdrive", "erp_context"] as const;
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

function resolveStoreRoot(deps: DocSearchDeps): string {
  const override = deps.env?.NAKO_DOC_STORE ?? process.env.NAKO_DOC_STORE;
  return override?.trim() ? override.trim() : join(deps.profileHome, "doc-store");
}

type SearchParams = {
  query?: string;
  doc_id?: string;
  folder?: string;
  doc_type?: (typeof DOC_TYPES)[number];
  source?: (typeof DOC_SOURCES)[number];
  account?: string;
  modified_after?: string;
  modified_before?: string;
  include_trashed: boolean;
  limit: number;
  log_outcome?: "hit" | "miss";
  search_id?: string;
  chunk_location?: string;
  how_found?: string;
  notes?: string;
};

type HitRow = {
  doc_id: string;
  location: string;
  deep_link: string;
  name: string;
  doc_type: string;
  source: string;
  account: string;
  remote_id: string;
  folder_path: string;
  modified_time: string;
  local_path: string;
  web_view_link: string;
  bm25_score: number;
  snippet: string;
};

function recordJudgment(storeRoot: string, args: SearchParams) {
  if (!args.doc_id) return { error: "doc_id is required when recording log_outcome" };
  const logDb = openSearchLog(storeRoot);
  try {
    let resolvedQuery = args.query?.trim() ?? "";
    let indexCommit = "";
    if (args.search_id) {
      const row = logDb
        .query<{ query: string; index_commit: string }, [string]>(
          "SELECT query, index_commit FROM search_events WHERE search_id = ?",
        )
        .get(args.search_id);
      if (row) {
        if (!resolvedQuery) resolvedQuery = row.query;
        indexCommit = row.index_commit;
      }
    }
    if (!indexCommit) {
      indexCommit = readGitHeadCommit(join(storeRoot, "repo"));
    }
    const res = logDb
      .query(
        "INSERT INTO search_judgments(search_id, timestamp, query, outcome, doc_id, chunk_location, how_found, notes, index_commit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        args.search_id ?? null,
        new Date().toISOString(),
        resolvedQuery,
        args.log_outcome!,
        args.doc_id,
        args.chunk_location ?? "",
        args.how_found ?? "",
        args.notes ?? "",
        indexCommit,
      );
    return {
      recorded: true,
      id: Number(res.lastInsertRowid),
      search_id: args.search_id ?? null,
      query: resolvedQuery,
      outcome: args.log_outcome,
      doc_id: args.doc_id,
      chunk_location: args.chunk_location ?? "",
      index_commit: indexCommit,
    };
  } finally {
    logDb.close();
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

function buildWhereClause(ftsQuery: string, args: SearchParams): { where: string[]; params: Array<string | number> } {
  const where: string[] = ["chunks_fts MATCH ?"];
  const params: Array<string | number> = [ftsQuery];
  if (!args.include_trashed) where.push("d.trashed = 0");
  if (args.folder) {
    const norm = args.folder.replace(/^\/+|\/+$/g, "");
    where.push("(d.folder_path = ? OR d.folder_path LIKE ? OR d.folder_path LIKE ? OR d.folder_path LIKE ?)");
    params.push(norm, `${norm}/%`, `%/${norm}`, `%/${norm}/%`);
  }
  if (args.doc_type) {
    where.push("d.doc_type = ?");
    params.push(args.doc_type);
  }
  if (args.source) {
    where.push("d.source = ?");
    params.push(args.source);
  }
  if (args.account) {
    where.push("d.account = ?");
    params.push(args.account);
  }
  if (args.modified_after) {
    where.push("d.modified_time >= ?");
    params.push(args.modified_after);
  }
  if (args.modified_before) {
    where.push("d.modified_time <= ?");
    params.push(args.modified_before);
  }
  params.push(args.limit);
  return { where, params };
}

function recordSearchEvent(
  storeRoot: string,
  payload: {
    searchId: string;
    query: string;
    args: SearchParams;
    indexCommit: string;
    latencyMs: number;
    results: Array<{ rank: number; score: number; doc_id: string; location: string; deep_link: string }>;
  },
): void {
  try {
    const logDb = openSearchLog(storeRoot);
    try {
      logDb
        .query(
          "INSERT INTO search_events(search_id, timestamp, query, filters_json, retriever, index_commit, latency_ms, results_json, caller) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          payload.searchId,
          new Date().toISOString(),
          payload.query,
          JSON.stringify({
            folder: payload.args.folder ?? null,
            doc_type: payload.args.doc_type ?? null,
            source: payload.args.source ?? null,
            account: payload.args.account ?? null,
            modified_after: payload.args.modified_after ?? null,
            modified_before: payload.args.modified_before ?? null,
            include_trashed: payload.args.include_trashed,
            limit: payload.args.limit,
          }),
          "fts5_bm25_v1",
          payload.indexCommit,
          payload.latencyMs,
          JSON.stringify(payload.results),
          "native_tool",
        );
    } finally {
      logDb.close();
    }
  } catch {
    // Search results still return cleanly even if logging fails.
  }
}

function runFtsSearch(db: Database, storeRoot: string, repoDir: string, args: SearchParams) {
  const rawQuery = args.query?.trim() ?? "";
  const t0 = performance.now();
  const ftsQuery = escapeDocFtsQuery(rawQuery);
  const indexCommit = readGitHeadCommit(repoDir);
  if (!ftsQuery) {
    return { search_id: "", query: rawQuery, index_commit: indexCommit, latency_ms: 0, results: [] };
  }

  const { where, params } = buildWhereClause(ftsQuery, args);
  const sql = `
    SELECT
      c.doc_id, c.location, c.deep_link,
      d.name, d.doc_type, d.source, d.account, d.remote_id,
      d.folder_path, d.modified_time, d.local_path, d.web_view_link,
      bm25(chunks_fts, 4.0, 2.0, 3.0, 1.0) AS bm25_score,
      snippet(chunks_fts, 3, '<<', '>>', '...', 24) AS snippet
    FROM chunks_fts
    JOIN chunks c ON c.id = chunks_fts.rowid
    JOIN docs d ON d.doc_id = c.doc_id
    WHERE ${where.join(" AND ")}
    ORDER BY bm25_score ASC
    LIMIT ?
  `;

  const rows = db.query<HitRow, Array<string | number>>(sql).all(...params);
  const results = rows.map((row, idx) => ({
    rank: idx + 1,
    score: Number((-row.bm25_score).toFixed(4)),
    doc_id: row.doc_id,
    remote_id: row.remote_id,
    name: row.name,
    doc_type: row.doc_type,
    source: row.source,
    account: row.account,
    folder_path: row.folder_path,
    modified_time: row.modified_time,
    location: row.location,
    deep_link: row.deep_link || row.web_view_link,
    snippet: row.snippet,
    local_path: join(repoDir, row.local_path),
  }));

  const latencyMs = Number((performance.now() - t0).toFixed(3));
  const searchId = randomBytes(8).toString("hex");
  recordSearchEvent(storeRoot, {
    searchId,
    query: rawQuery,
    args,
    indexCommit,
    latencyMs,
    results: results.map((r) => ({
      rank: r.rank,
      score: r.score,
      doc_id: r.doc_id,
      location: r.location,
      deep_link: r.deep_link,
    })),
  });

  return { search_id: searchId, query: rawQuery, index_commit: indexCommit, latency_ms: latencyMs, results };
}

export function createDocSearchTools(deps: DocSearchDeps): RegisteredTool[] {
  return [
    defineTool({
      name: "doc_search",
      description:
        "Search locally cached Google Drive and ERP context documents (SQLite FTS5 BM25) with folder, type, source, and date filters; read one cached doc by doc_id; or record a hit/miss judgment for replay evaluation.",
      parameters: z.object({
        query: z.string().optional(),
        doc_id: z.string().optional(),
        folder: z.string().optional(),
        doc_type: z.enum(DOC_TYPES).optional(),
        source: z.enum(DOC_SOURCES).optional(),
        account: z.string().optional(),
        modified_after: z.string().optional(),
        modified_before: z.string().optional(),
        include_trashed: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
        log_outcome: z.enum(["hit", "miss"]).optional(),
        search_id: z.string().optional(),
        chunk_location: z.string().optional(),
        how_found: z.string().optional(),
        notes: z.string().optional(),
      }),
      execute: async (args) => {
        const storeRoot = resolveStoreRoot(deps);
        if (args.log_outcome) return recordJudgment(storeRoot, args);

        const repoDir = join(storeRoot, "repo");
        const indexPath = join(storeRoot, "index.sqlite");
        if (!existsSync(indexPath)) {
          return {
            error: `Local document cache index not initialized at ${indexPath}. Run google_api.py cache sync first.`,
          };
        }

        const db = new Database(indexPath, { readonly: true });
        db.run("PRAGMA busy_timeout=5000");
        try {
          if (args.doc_id && !args.query?.trim()) {
            return readCachedDoc(db, repoDir, args.doc_id, args.limit);
          }
          if (!args.query?.trim()) {
            return { error: "Pass a query to search, a doc_id to inspect, or log_outcome + doc_id to log feedback." };
          }
          return runFtsSearch(db, storeRoot, repoDir, args);
        } finally {
          db.close();
        }
      },
    }),
  ];
}
