import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { escapeDocFtsQuery } from "./tools/docs.ts";

export class DocNotFoundError extends Error {}

export type DocRemote = {
  kind: "gdrive" | "erp_context";
  label: string;
  url: string;
};

export type DocSummary = {
  doc_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  modified_time: string;
  last_synced_at: string;
  remotes: DocRemote[];
};

export type DocsListResult = {
  initialized: boolean;
  docs: DocSummary[];
  synced_at: string | null;
  healthy: boolean;
  sync_error: string;
};

export type DocSheetTab = {
  title: string;
  gid: string;
};

export type DocSlide = {
  index: number;
  title: string;
  asset: string;
  notes: string;
};

export type DocAssetRef = {
  path: string;
  content_type: string;
  filename: string;
};

export type DocReadResult =
  | { kind: "markdown"; doc: DocSummary; markdown: string }
  | {
      kind: "slides";
      doc: DocSummary;
      revision_key: string;
      pdf_available: boolean;
      slides: DocSlide[];
      markdown: string;
    }
  | {
      kind: "sheet";
      doc: DocSummary;
      tabs: DocSheetTab[];
      active_tab: string;
      rows: string[][];
      formulas: Record<string, string>;
      truncated: boolean;
    }
  | { kind: "text"; doc: DocSummary; text: string }
  | { kind: "unsupported"; doc: DocSummary };

export type DocSearchHit = {
  doc_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  location: string;
  heading: string;
  tab: string;
  row_start: number | null;
  row_end: number | null;
  snippet: string;
};

export type DocsSearchResult = {
  query: string;
  results: DocSearchHit[];
};

type DocRow = {
  doc_id: string;
  source: string;
  account: string;
  remote_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  modified_time: string;
  web_view_link: string;
  local_path: string;
  last_synced_at: string;
  meta_json: string;
};

type RemoteRefRow = {
  doc_id: string;
  remote_name: string;
  remote_id: string;
};

type SyncHealth = {
  consecutive_failures?: number;
  alerting?: boolean;
  last_error?: string;
};

type SheetTabMeta = {
  sheetId?: number | string;
  title?: string;
  csv_file?: string;
  formulas_file?: string;
};

type SearchHitRow = {
  doc_id: string;
  location: string;
  name: string;
  doc_type: string;
  folder_path: string;
  bm25_score: number;
  snippet: string;
};

const MAX_SHEET_ROWS = 5000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const SAFE_SLIDE_PNG = /^[A-Za-z0-9._-]+\.png$/;
const SAFE_SLIDE_PDF = /^[A-Za-z0-9._-]+\.pdf$/;
const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]+$/;

type SlideManifestRaw = {
  doc_id?: unknown;
  revision_key?: unknown;
  pdf_file?: unknown;
  slides?: unknown;
};

type ValidSlidePreview = {
  dir: string;
  revision_key: string;
  pdf_file: string;
  pdf_available: boolean;
  slides: DocSlide[];
};

function sanitizeRefKey(docId: string): string {
  return docId.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function sanitizeDownloadBase(name: string): string {
  const safeChars = Array.from(name, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 32 || "/\\:*?\"<>|".includes(ch) ? "_" : ch;
  }).join("");
  const cleaned = safeChars.replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 120) || "deck";
}

function parseManifestSlide(item: unknown, dir: string, fallbackIndex: number): DocSlide | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const asset = typeof rec.asset === "string" ? rec.asset : "";
  if (!SAFE_SLIDE_PNG.test(asset)) return null;
  const assetPath = safeInside(dir, asset);
  if (!assetPath || !existsSync(assetPath)) return null;
  const idx = typeof rec.index === "number" && Number.isInteger(rec.index) && rec.index > 0 ? rec.index : fallbackIndex;
  return {
    index: idx,
    title: typeof rec.title === "string" ? rec.title : "",
    asset,
    notes: typeof rec.notes === "string" ? rec.notes : "",
  };
}

function readSlidesPreview(storeRoot: string, docId: string): ValidSlidePreview | null {
  const dir = safeInside(join(storeRoot, "previews"), sanitizeRefKey(docId));
  if (!dir) return null;
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  let raw = "";
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch {
    return null;
  }
  const parsed = safeJsonParse<SlideManifestRaw>(raw);
  if (!parsed || parsed.doc_id !== docId || !Array.isArray(parsed.slides) || parsed.slides.length === 0) {
    return null;
  }
  const slides: DocSlide[] = [];
  for (const item of parsed.slides) {
    const slide = parseManifestSlide(item, dir, slides.length + 1);
    if (!slide) return null;
    slides.push(slide);
  }
  const rawPdf = typeof parsed.pdf_file === "string" ? parsed.pdf_file : "";
  const pdfPath = rawPdf && SAFE_SLIDE_PDF.test(rawPdf) ? safeInside(dir, rawPdf) : null;
  const pdfAvailable = Boolean(pdfPath && existsSync(pdfPath));
  return {
    dir,
    revision_key: typeof parsed.revision_key === "string" ? parsed.revision_key : "",
    pdf_file: pdfAvailable ? rawPdf : "",
    pdf_available: pdfAvailable,
    slides,
  };
}

export function resolveDocStoreRoot(profileHome: string, env?: Record<string, string | undefined>): string {
  const source = env ?? process.env;
  const override = source.NAKO_DOC_STORE;
  return override?.trim() ? override.trim() : join(profileHome, "doc-store");
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeInside(root: string, rel: string): string | null {
  if (!rel) return null;
  const base = resolve(root);
  const full = resolve(base, rel);
  const relBack = relative(base, full);
  if (!relBack || relBack.startsWith("..") || relBack.includes("/../")) return null;
  return full;
}

function readSyncHealth(storeRoot: string): { healthy: boolean; sync_error: string } {
  const path = join(storeRoot, "sync_health.json");
  if (!existsSync(path)) return { healthy: true, sync_error: "" };
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { healthy: true, sync_error: "" };
  }
  const parsed = safeJsonParse<SyncHealth>(raw);
  if (!parsed) return { healthy: true, sync_error: "" };
  const failing = Boolean(parsed.alerting) || Number(parsed.consecutive_failures ?? 0) > 0;
  return {
    healthy: !failing,
    sync_error: failing ? String(parsed.last_error ?? "") : "",
  };
}

function safeWebUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

function remotesForDoc(row: DocRow, refs: RemoteRefRow[]): DocRemote[] {
  const meta = safeJsonParse<{ remotes?: Record<string, Record<string, unknown>> }>(row.meta_json);
  const metaRemotes = meta?.remotes ?? {};
  const names = new Set<string>();
  if (row.source === "gdrive" || row.source === "erp_context") names.add(row.source);
  for (const ref of refs) names.add(ref.remote_name);
  for (const key of Object.keys(metaRemotes)) names.add(key);

  const remotes: DocRemote[] = [];
  if (names.has("gdrive")) {
    const url = safeWebUrl(metaRemotes.gdrive?.web_view_link) || safeWebUrl(row.web_view_link);
    remotes.push({ kind: "gdrive", label: "Drive", url });
  }
  if (names.has("erp_context")) {
    const url =
      safeWebUrl(metaRemotes.erp_context?.web_view_link) ||
      safeWebUrl(metaRemotes.erp_context?.url) ||
      (row.source === "erp_context" ? safeWebUrl(row.web_view_link) : "");
    remotes.push({ kind: "erp_context", label: "ERP", url });
  }
  return remotes;
}

function toDocSummary(row: DocRow, refs: RemoteRefRow[]): DocSummary {
  return {
    doc_id: row.doc_id,
    name: row.name,
    doc_type: row.doc_type,
    folder_path: row.folder_path,
    modified_time: row.modified_time,
    last_synced_at: row.last_synced_at,
    remotes: remotesForDoc(row, refs),
  };
}

function readRemoteRefsByDoc(db: Database): Map<string, RemoteRefRow[]> {
  const byDoc = new Map<string, RemoteRefRow[]>();
  const hasTable = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_refs'")
    .get();
  if (!hasTable) return byDoc;
  const rows = db.query<RemoteRefRow, []>("SELECT doc_id, remote_name, remote_id FROM remote_refs").all();
  for (const row of rows) {
    const existing = byDoc.get(row.doc_id);
    if (existing) existing.push(row);
    else byDoc.set(row.doc_id, [row]);
  }
  return byDoc;
}

function openIndex(storeRoot: string): Database | null {
  const indexPath = join(storeRoot, "index.sqlite");
  if (!existsSync(indexPath)) return null;
  const db = new Database(indexPath, { readonly: true });
  db.run("PRAGMA busy_timeout=5000");
  return db;
}

export function listCachedDocs(profileHome: string, env?: Record<string, string | undefined>): DocsListResult {
  const storeRoot = resolveDocStoreRoot(profileHome, env);
  const { healthy, sync_error } = readSyncHealth(storeRoot);
  const db = openIndex(storeRoot);
  if (!db) {
    return { initialized: false, docs: [], synced_at: null, healthy, sync_error };
  }
  try {
    const rows = db
      .query<DocRow, []>(
        `SELECT doc_id, source, account, remote_id, name, doc_type, folder_path,
                modified_time, web_view_link, local_path, last_synced_at, meta_json
         FROM docs
         WHERE trashed = 0
         ORDER BY folder_path ASC, name ASC`,
      )
      .all();
    const refsByDoc = readRemoteRefsByDoc(db);
    const docs = rows.map((row) => toDocSummary(row, refsByDoc.get(row.doc_id) ?? []));
    let syncedAt: string | null = null;
    for (const row of rows) {
      if (row.last_synced_at && (!syncedAt || row.last_synced_at > syncedAt)) {
        syncedAt = row.last_synced_at;
      }
    }
    return { initialized: true, docs, synced_at: syncedAt, healthy, sync_error };
  } finally {
    db.close();
  }
}

export function parseCsvRows(text: string, maxRows = MAX_SHEET_ROWS): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= maxRows) return { rows, truncated: i + 1 < text.length };
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return { rows, truncated: false };
}

function readSheetFromDir(doc: DocSummary, dir: string, requestedTab?: string | null): DocReadResult {
  const metaPath = join(dir, "sheet_meta.json");
  const meta = safeJsonParse<{ tabs?: SheetTabMeta[] }>(readFileSync(metaPath, "utf8"));
  const tabList = (meta?.tabs ?? []).filter((t): t is SheetTabMeta & { title: string; csv_file: string } =>
    Boolean(t.title && t.csv_file),
  );
  if (tabList.length === 0) return { kind: "unsupported", doc };

  const picked =
    (requestedTab ? tabList.find((t) => t.title === requestedTab || String(t.sheetId ?? "") === requestedTab) : null) ??
    tabList[0]!;
  const csvPath = safeInside(dir, picked.csv_file);
  if (!csvPath || !existsSync(csvPath)) return { kind: "unsupported", doc };

  const { rows, truncated } = parseCsvRows(readFileSync(csvPath, "utf8"));
  let formulas: Record<string, string> = {};
  if (picked.formulas_file) {
    const formulasPath = safeInside(dir, picked.formulas_file);
    if (formulasPath && existsSync(formulasPath)) {
      const parsed = safeJsonParse<Record<string, unknown>>(readFileSync(formulasPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") clean[k] = v;
        }
        formulas = clean;
      }
    }
  }

  return {
    kind: "sheet",
    doc,
    tabs: tabList.map((t) => ({ title: t.title, gid: String(t.sheetId ?? "") })),
    active_tab: picked.title,
    rows,
    formulas,
    truncated,
  };
}

function readBoundedText(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(MAX_TEXT_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, MAX_TEXT_BYTES + 1, 0);
    if (bytesRead <= MAX_TEXT_BYTES) {
      return buf.subarray(0, bytesRead).toString("utf8");
    }
    return `${buf.subarray(0, MAX_TEXT_BYTES).toString("utf8")}\n\n…(truncated)`;
  } finally {
    closeSync(fd);
  }
}

export function readCachedDocContent(
  profileHome: string,
  docId: string,
  tab?: string | null,
  env?: Record<string, string | undefined>,
): DocReadResult {
  const storeRoot = resolveDocStoreRoot(profileHome, env);
  const db = openIndex(storeRoot);
  if (!db) throw new DocNotFoundError("Local document cache is not initialized");
  try {
    const row = db
      .query<DocRow, [string]>(
        `SELECT doc_id, source, account, remote_id, name, doc_type, folder_path,
                modified_time, web_view_link, local_path, last_synced_at, meta_json
         FROM docs
         WHERE doc_id = ? AND trashed = 0`,
      )
      .get(docId);
    if (!row) throw new DocNotFoundError("No cached document with that id");

    const refsByDoc = readRemoteRefsByDoc(db);
    const doc = toDocSummary(row, refsByDoc.get(row.doc_id) ?? []);
    const repoDir = join(storeRoot, "repo");
    const dir = safeInside(repoDir, row.local_path);
    if (!dir || !existsSync(dir)) return { kind: "unsupported", doc };

    if (existsSync(join(dir, "sheet_meta.json"))) {
      return readSheetFromDir(doc, dir, tab);
    }
    const mdPath = join(dir, "content.md");
    if (doc.doc_type === "slides") {
      const preview = readSlidesPreview(storeRoot, doc.doc_id);
      if (preview) {
        return {
          kind: "slides",
          doc,
          revision_key: preview.revision_key,
          pdf_available: preview.pdf_available,
          slides: preview.slides,
          markdown: existsSync(mdPath) ? readBoundedText(mdPath) : "",
        };
      }
    }
    if (existsSync(mdPath)) {
      return { kind: "markdown", doc, markdown: readBoundedText(mdPath) };
    }
    for (const candidate of ["content.csv", "data.csv"]) {
      const csvPath = join(dir, candidate);
      if (existsSync(csvPath)) {
        const { rows, truncated } = parseCsvRows(readFileSync(csvPath, "utf8"));
        return { kind: "sheet", doc, tabs: [{ title: doc.name, gid: "0" }], active_tab: doc.name, rows, formulas: {}, truncated };
      }
    }
    for (const candidate of ["content.txt", "extracted.txt"]) {
      const txtPath = join(dir, candidate);
      if (existsSync(txtPath)) {
        return { kind: "text", doc, text: readBoundedText(txtPath) };
      }
    }
    const fallbackCsv = readdirSync(dir).find((name) => name.endsWith(".csv"));
    if (fallbackCsv) {
      const { rows, truncated } = parseCsvRows(readFileSync(join(dir, fallbackCsv), "utf8"));
      return { kind: "sheet", doc, tabs: [{ title: doc.name, gid: "0" }], active_tab: doc.name, rows, formulas: {}, truncated };
    }
    return { kind: "unsupported", doc };
  } finally {
    db.close();
  }
}

export function resolveCachedDocAsset(
  profileHome: string,
  docId: string,
  assetName: string,
  env?: Record<string, string | undefined>,
): DocAssetRef {
  if (!assetName || assetName === "." || assetName === ".." || !SAFE_ASSET_NAME.test(assetName)) {
    throw new DocNotFoundError("No cached document asset with that name");
  }
  const storeRoot = resolveDocStoreRoot(profileHome, env);
  const db = openIndex(storeRoot);
  if (!db) throw new DocNotFoundError("Local document cache is not initialized");
  try {
    const row = db
      .query<{ doc_id: string; name: string; doc_type: string }, [string]>(
        `SELECT doc_id, name, doc_type FROM docs WHERE doc_id = ? AND trashed = 0`,
      )
      .get(docId);
    if (!row || row.doc_type !== "slides") {
      throw new DocNotFoundError("No cached document asset with that id");
    }
    const preview = readSlidesPreview(storeRoot, row.doc_id);
    if (!preview) throw new DocNotFoundError("No preview assets cached for that document");

    if (preview.pdf_available && assetName === preview.pdf_file) {
      const fullPath = safeInside(preview.dir, preview.pdf_file);
      if (!fullPath || !existsSync(fullPath)) throw new DocNotFoundError("Cached PDF asset is missing");
      return {
        path: fullPath,
        content_type: "application/pdf",
        filename: `${sanitizeDownloadBase(row.name)}.pdf`,
      };
    }
    const slide = preview.slides.find((s) => s.asset === assetName);
    if (!slide) throw new DocNotFoundError("No cached slide asset with that name");
    const fullPath = safeInside(preview.dir, slide.asset);
    if (!fullPath || !existsSync(fullPath)) throw new DocNotFoundError("Cached slide asset is missing");
    return {
      path: fullPath,
      content_type: "image/png",
      filename: slide.asset,
    };
  } finally {
    db.close();
  }
}

function unescapeLocationText(raw: string): string {
  return raw
    .replace(/\\([\\`*_{}[\]()#+\-.!$])/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/\s*\(part \d+\)\s*$/i, "")
    .trim();
}

function parseChunkLocation(raw: string): { location: string; heading: string; tab: string; row_start: number | null; row_end: number | null } {
  const trimmed = raw.trim();
  const tabMatch = /^Tab:\s*(.+?),\s*Rows?\s*(\d+)(?:\s*-\s*(\d+))?$/i.exec(trimmed);
  if (tabMatch) {
    const tab = tabMatch[1]!.trim();
    const rowStart = Number(tabMatch[2]);
    const rowEnd = tabMatch[3] ? Number(tabMatch[3]) : rowStart;
    return {
      location: `${tab} · rows ${rowStart}-${rowEnd}`,
      heading: "",
      tab,
      row_start: rowStart,
      row_end: rowEnd,
    };
  }
  const headingMatch = /^Heading:\s*(.+)$/i.exec(trimmed);
  if (headingMatch) {
    const heading = unescapeLocationText(headingMatch[1]!);
    return { location: heading, heading, tab: "", row_start: null, row_end: null };
  }
  const clean = unescapeLocationText(trimmed);
  return { location: clean, heading: "", tab: "", row_start: null, row_end: null };
}

function cleanSnippet(raw: string): string {
  return raw
    .replace(/\s*\[=[^\]]*\]/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!$])/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function searchCachedDocs(
  profileHome: string,
  query: string,
  limit = 30,
  env?: Record<string, string | undefined>,
): DocsSearchResult {
  const trimmed = query.trim();
  if (!trimmed) return { query: "", results: [] };

  const storeRoot = resolveDocStoreRoot(profileHome, env);
  const db = openIndex(storeRoot);
  if (!db) return { query: trimmed, results: [] };

  const bounded = Math.max(1, Math.min(50, Math.floor(limit || 30)));
  try {
    const results: DocSearchHit[] = [];
    const matchedDocs = new Set<string>();
    const ftsQuery = escapeDocFtsQuery(trimmed);

    if (ftsQuery) {
      const rows = db
        .query<SearchHitRow, [string, number]>(
          `SELECT
             c.doc_id, c.location,
             d.name, d.doc_type, d.folder_path,
             bm25(chunks_fts, 4.0, 2.0, 3.0, 1.0) AS bm25_score,
             snippet(chunks_fts, 3, '<<', '>>', '...', 24) AS snippet
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           JOIN docs d ON d.doc_id = c.doc_id
           WHERE chunks_fts MATCH ? AND d.trashed = 0
           ORDER BY bm25_score ASC
           LIMIT ?`,
        )
        .all(ftsQuery, bounded);

      for (const row of rows) {
        matchedDocs.add(row.doc_id);
        const loc = parseChunkLocation(row.location);
        results.push({
          doc_id: row.doc_id,
          name: row.name,
          doc_type: row.doc_type,
          folder_path: row.folder_path,
          location: loc.location,
          heading: loc.heading,
          tab: loc.tab,
          row_start: loc.row_start,
          row_end: loc.row_end,
          snippet: cleanSnippet(row.snippet),
        });
      }
    }

    if (results.length < bounded) {
      const escaped = trimmed.toLowerCase().replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;
      const titleRows = db
        .query<Pick<DocRow, "doc_id" | "name" | "doc_type" | "folder_path">, [string, number]>(
          `SELECT doc_id, name, doc_type, folder_path
           FROM docs
           WHERE trashed = 0 AND lower(name) LIKE ? ESCAPE '\\'
           ORDER BY name ASC
           LIMIT ?`,
        )
        .all(like, bounded);
      for (const row of titleRows) {
        if (matchedDocs.has(row.doc_id) || results.length >= bounded) continue;
        matchedDocs.add(row.doc_id);
        results.push({
          doc_id: row.doc_id,
          name: row.name,
          doc_type: row.doc_type,
          folder_path: row.folder_path,
          location: "",
          heading: "",
          tab: "",
          row_start: null,
          row_end: null,
          snippet: "",
        });
      }
    }

    return { query: trimmed, results };
  } finally {
    db.close();
  }
}
