import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../src/providers/types.ts";
import { createBuiltinTools } from "../src/tools/index.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function seedDocStore(profileHome: string) {
  const storeRoot = join(profileHome, "doc-store");
  const repoGit = join(storeRoot, "repo", ".git", "refs", "heads");
  mkdirSync(repoGit, { recursive: true });
  writeFileSync(join(storeRoot, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repoGit, "main"), "abc123def4567890abc123def4567890abc123de\n");

  const db = new Database(join(storeRoot, "index.sqlite"));
  db.run(`
    CREATE TABLE docs (
      doc_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      remote_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      doc_type TEXT NOT NULL DEFAULT 'other',
      folder_path TEXT NOT NULL DEFAULT '',
      parents_json TEXT NOT NULL DEFAULT '[]',
      owners_json TEXT NOT NULL DEFAULT '[]',
      last_modifying_user TEXT NOT NULL DEFAULT '',
      modified_time TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      head_revision_id TEXT NOT NULL DEFAULT '',
      md5_checksum TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER,
      web_view_link TEXT NOT NULL DEFAULT '',
      local_path TEXT NOT NULL DEFAULT '',
      base_commit TEXT NOT NULL DEFAULT '',
      trashed INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      location TEXT NOT NULL,
      deep_link TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      line_start INTEGER,
      line_end INTEGER
    );
    CREATE VIRTUAL TABLE chunks_fts USING fts5(
      title, folder_path, location, content, tokenize='porter unicode61'
    );
  `);

  const insertDoc = db.query(`
    INSERT INTO docs(doc_id, source, account, remote_id, name, mime_type, doc_type, folder_path, modified_time, version, head_revision_id, web_view_link, local_path, trashed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertChunk = db.query(`
    INSERT INTO chunks(doc_id, chunk_index, location, deep_link, content) VALUES (?, ?, ?, ?, ?)
  `);
  const insertFts = db.query(`
    INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, ?, ?, ?)
  `);

  insertDoc.run(
    "gdrive:work:doc1",
    "gdrive",
    "work",
    "doc1",
    "Op Model Logic",
    "application/vnd.google-apps.document",
    "doc",
    "Finance x Nako/Operating Model Forecast",
    "2026-12-04T12:00:00Z",
    "5",
    "rev_5",
    "https://docs.google.com/document/d/doc1/edit",
    "drive/work/Finance x Nako/Operating Model Forecast/Op Model Logic__doc1",
    0,
  );
  const c1 = insertChunk.run(
    "gdrive:work:doc1",
    0,
    "Heading: Monthly Vintages",
    "https://docs.google.com/document/d/doc1/edit#heading=h.vintages",
    "Decide whether or not to capitalize monthly vintage scrap-rate curves for credit loss reserves.",
  );
  insertFts.run(
    Number(c1.lastInsertRowid),
    "Op Model Logic",
    "Finance x Nako/Operating Model Forecast",
    "Heading: Monthly Vintages",
    "Decide whether or not to capitalize monthly vintage scrap-rate curves for credit loss reserves.",
  );
  const c1b = insertChunk.run(
    "gdrive:work:doc1",
    1,
    "Heading: Loss Reserves",
    "https://docs.google.com/document/d/doc1/edit#heading=h.reserves",
    "Revenue not recognized until delivery completes.",
  );
  insertFts.run(
    Number(c1b.lastInsertRowid),
    "Op Model Logic",
    "Finance x Nako/Operating Model Forecast",
    "Heading: Loss Reserves",
    "Revenue not recognized until delivery completes.",
  );

  insertDoc.run(
    "gdrive:work:sheet1",
    "gdrive",
    "work",
    "sheet1",
    "Close Schedule",
    "application/vnd.google-apps.spreadsheet",
    "sheet",
    "Finance x Nako/Month End Close",
    "2026-11-15T08:00:00Z",
    "2",
    "",
    "https://docs.google.com/spreadsheets/d/sheet1/edit",
    "drive/work/Finance x Nako/Month End Close/Close Schedule__sheet1",
    0,
  );
  const c2 = insertChunk.run(
    "gdrive:work:sheet1",
    0,
    "Tab: Summary, Rows 1-25",
    "https://docs.google.com/spreadsheets/d/sheet1/edit#gid=0&range=A1:D25",
    "R2: November | vintage cohort | 12500 [=SUM(C2:C10)]",
  );
  insertFts.run(
    Number(c2.lastInsertRowid),
    "Close Schedule",
    "Finance x Nako/Month End Close",
    "Tab: Summary, Rows 1-25",
    "R2: November | vintage cohort | 12500 [=SUM(C2:C10)]",
  );

  insertDoc.run(
    "gdrive:work:trashed1",
    "gdrive",
    "work",
    "trashed1",
    "Old Vintage Draft",
    "application/vnd.google-apps.document",
    "doc",
    "Finance x Nako/Archive",
    "2026-12-05T00:00:00Z",
    "1",
    "rev_1",
    "https://docs.google.com/document/d/trashed1/edit",
    "drive/work/Finance x Nako/Archive/Old Vintage Draft__trashed1",
    1,
  );
  const c3 = insertChunk.run(
    "gdrive:work:trashed1",
    0,
    "Heading: Deleted",
    "https://docs.google.com/document/d/trashed1/edit#heading=h.del",
    "Old vintage numbers should not appear in active search.",
  );
  insertFts.run(
    Number(c3.lastInsertRowid),
    "Old Vintage Draft",
    "Finance x Nako/Archive",
    "Heading: Deleted",
    "Old vintage numbers should not appear in active search.",
  );

  db.close();
  return storeRoot;
}

describe("doc_search", () => {
  test("searches FTS5 with subtree/type/date filters, excludes trashed, reads doc_id, and logs replayable searches + judgments", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-doc-search-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const storeRoot = seedDocStore(home);

    const built = createBuiltinTools({ profileHome: home });
    cleanups.push(() => built.shutdown());
    const ctx: ToolContext = { sessionId: "s1", profileName: "default", profileHome: home, cwd: home };
    const call = async (args: unknown) => (await built.registry.call("doc_search", args, ctx)) as Record<string, any>;

    // Punctuation-safe FTS5 query matching across active docs while excluding trashed ones.
    const all = await call({ query: "scrap-rate OR vintage" });
    expect(all.index_commit).toBe("abc123def4567890abc123def4567890abc123de");
    expect(all.search_id).toBeTruthy();
    expect(all.results.map((r: any) => r.doc_id)).toEqual(["gdrive:work:doc1", "gdrive:work:sheet1"]);
    expect(all.results[0].deep_link).toBe("https://docs.google.com/document/d/doc1/edit#heading=h.vintages");
    expect(all.results[1].deep_link).toBe("https://docs.google.com/spreadsheets/d/sheet1/edit#gid=0&range=A1:D25");

    // Folder subtree filter alone isolates the matching folder even when other active docs match the query.
    const byFolder = await call({ query: "vintage", folder: "Finance x Nako/Month End Close" });
    expect(byFolder.results.map((r: any) => r.doc_id)).toEqual(["gdrive:work:sheet1"]);

    // Type + date filters narrow results independently too.
    const byTypeAndDate = await call({
      query: "vintage",
      doc_type: "doc",
      modified_after: "2026-12-01T00:00:00Z",
    });
    expect(byTypeAndDate.results.map((r: any) => r.doc_id)).toEqual(["gdrive:work:doc1"]);

    // Lowercase and/or/not are plain words, never FTS5 boolean operators; consecutive uppercase operators don't error.
    const lowerOrNot = await call({ query: "whether or not to capitalize" });
    expect(lowerOrNot.results.map((r: any) => r.doc_id)).toEqual(["gdrive:work:doc1"]);
    const lowerNot = await call({ query: "revenue not recognized" });
    expect(lowerNot.results.map((r: any) => r.doc_id)).toEqual(["gdrive:work:doc1"]);
    const upperConsec = await call({ query: "vintage OR NOT capitalize" });
    expect(upperConsec.results.length).toBeGreaterThan(0);

    // Inspecting a single cached doc returns its metadata, base_commit, chunks, and truncation flag.
    const single = await call({ doc_id: "gdrive:work:doc1", limit: 1 });
    expect(single.doc.name).toBe("Op Model Logic");
    expect(single.doc.base_commit).toBe("");
    expect(single.chunks).toHaveLength(1);
    expect(single.total_chunks).toBe(2);
    expect(single.has_more).toBe(true);
    expect(single.chunks[0].location).toBe("Heading: Monthly Vintages");

    // Record a hit linked to search_id and a standalone miss, then verify replayable SQLite log with index_commit.
    const hit = await call({
      log_outcome: "hit",
      search_id: all.search_id,
      doc_id: "gdrive:work:doc1",
      chunk_location: "Heading: Monthly Vintages",
    });
    expect(hit).toMatchObject({ recorded: true, outcome: "hit", query: "scrap-rate OR vintage" });

    const miss = await call({
      log_outcome: "miss",
      query: "bad debt allowance",
      doc_id: "gdrive:work:doc1",
      how_found: "rg",
    });
    expect(miss).toMatchObject({
      recorded: true,
      outcome: "miss",
      doc_id: "gdrive:work:doc1",
      index_commit: "abc123def4567890abc123def4567890abc123de",
    });

    const logDb = new Database(join(storeRoot, "search_log.sqlite"), { readonly: true });
    const events = logDb.query<{ search_id: string; index_commit: string; query: string }, []>(
      "SELECT search_id, index_commit, query FROM search_events ORDER BY rowid ASC",
    ).all();
    const judgments = logDb.query<{ outcome: string; doc_id: string; how_found: string; index_commit: string }, []>(
      "SELECT outcome, doc_id, how_found, index_commit FROM search_judgments ORDER BY id ASC",
    ).all();
    logDb.close();

    expect(events).toHaveLength(6);
    expect(events[0]).toMatchObject({
      search_id: all.search_id,
      index_commit: "abc123def4567890abc123def4567890abc123de",
      query: "scrap-rate OR vintage",
    });
    expect(judgments).toEqual([
      {
        outcome: "hit",
        doc_id: "gdrive:work:doc1",
        how_found: "",
        index_commit: "abc123def4567890abc123def4567890abc123de",
      },
      {
        outcome: "miss",
        doc_id: "gdrive:work:doc1",
        how_found: "rg",
        index_commit: "abc123def4567890abc123def4567890abc123de",
      },
    ]);
  });
});
