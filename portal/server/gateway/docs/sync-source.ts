/** Syncs any service's documents into the local store: pull, diff, trash detection and retries. */
import {
  chunkMarkdownDoc,
  DirtyDocError,
  DocStore,
  utcNowIso,
  type SavedDocumentResult,
} from "../../../../agent/src/docs/store.ts";
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  errorMessage,
  loadJsonState,
  saveJsonState,
  type SourceSyncStats,
  type QueuedDirty,
  type QueuedFailure,
} from "./sync-types.ts";

export type SourceDocument = {
  id: string;
  title?: string;
  body?: string;
  revision?: number | string;
  updatedAt?: string;
  owner?: { name?: string } | null;
  updatedBy?: { name?: string } | null;
};

/** Where documents come from. `source` and `prefix` name them in the store, so keep both stable. */
export type DocumentSource = {
  source: string;
  prefix: string;
  folder: string;
  link(id: string, heading: string): string;
  list(page: number): Promise<{ data: SourceDocument[]; more: boolean }>;
  get(id: string): Promise<SourceDocument>;
};

async function pullDocument(
  store: DocStore,
  from: DocumentSource,
  remoteId: string,
  options: { docId?: string; commitReason?: string; allowDirty?: boolean } = {},
): Promise<SavedDocumentResult> {
  store.ensureInitialized();
  const doc = await from.get(remoteId);
  const targetDocId = options.docId || `${from.prefix}:${remoteId}`;
  const title = doc.title || remoteId;
  const body = doc.body ?? "";
  const revision = String(doc.revision ?? 1);
  const updatedAt = doc.updatedAt ?? "";
  const owner = doc.owner?.name ?? "";
  const updatedBy = doc.updatedBy?.name ?? "";
  const webLink = from.link(remoteId, "");

  const chunks = chunkMarkdownDoc(body, { webViewLink: webLink, link: heading => from.link(remoteId, heading) });
  return store.saveDocument({
    docId: targetDocId,
    source: from.source,
    account: from.prefix,
    remoteId,
    name: title,
    mimeType: "text/markdown",
    folderPath: from.folder,
    parents: [],
    owners: owner ? [owner] : [],
    lastModifyingUser: updatedBy,
    modifiedTime: updatedAt,
    version: revision,
    headRevisionId: revision,
    md5Checksum: "",
    sizeBytes: Buffer.byteLength(body, "utf8"),
    webViewLink: webLink,
    files: { "content.md": body.endsWith("\n") ? body : `${body}\n` },
    chunks,
    syncRemote: from.source,
    commitReason: options.commitReason ?? "Sync",
    allowDirty: options.allowDirty,
  });
}

function recordDirty(
  err: DirtyDocError,
  remoteId: string,
  dirtyDocs: Record<string, QueuedDirty>,
  stats: SourceSyncStats,
): void {
  const entry: QueuedDirty = { doc_id: err.docId, rel_dir: err.relDir, dirty_files: err.dirtyFiles, flagged_at: utcNowIso() };
  dirtyDocs[remoteId] = entry;
  stats.dirty_skipped.push({ remote_id: remoteId, ...entry });
}

async function syncItem(
  store: DocStore,
  from: DocumentSource,
  item: { id?: string; revision?: number | string; updatedAt?: string; title?: string },
  stats: SourceSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  const remoteId = String(item.id ?? "");
  const linked = store.findDocByRemote(from.source, remoteId);
  if (linked && linked.source !== from.source) {
    stats.skipped += 1;
    delete failedPulls[remoteId];
    delete dirtyDocs[remoteId];
    return;
  }

  const docId = `${from.prefix}:${remoteId}`;
  const existing = store.getDoc(docId);
  const itemRev = item.revision !== undefined && item.revision !== null ? String(item.revision) : "";
  const itemUpdated = item.updatedAt ?? "";
  const itemTitle = item.title ?? "";

  const unchanged =
    existing &&
    !existing.trashed &&
    !(remoteId in failedPulls) &&
    !(remoteId in dirtyDocs) &&
    existing.version === itemRev &&
    existing.modified_time === itemUpdated &&
    existing.name === itemTitle;
  if (unchanged) {
    stats.skipped += 1;
    return;
  }

  try {
    await pullDocument(store, from, remoteId, { docId, commitReason: "Sync" });
    stats.pulled += 1;
    delete failedPulls[remoteId];
    delete dirtyDocs[remoteId];
  } catch (err) {
    if (err instanceof DirtyDocError) {
      recordDirty(err, remoteId, dirtyDocs, stats);
    } else {
      const msg = errorMessage(err);
      const prev = failedPulls[remoteId];
      failedPulls[remoteId] = { name: itemTitle, error: msg, failed_at: utcNowIso(), attempts: (prev?.attempts ?? 0) + 1 };
      stats.errors.push({ remote_id: remoteId, name: itemTitle, error: msg });
    }
  }
}

export async function syncSource(
  store: DocStore,
  from: DocumentSource,
  options: { lockTimeoutMs?: number } = {},
): Promise<SourceSyncStats> {
  store.ensureInitialized();
  const t0 = performance.now();
  const failedKey = `failed_pulls:${from.source}`;
  const dirtyKey = `dirty_docs:${from.source}`;
  const stats: SourceSyncStats = {
    source: from.source,
    listed: 0,
    pulled: 0,
    removed: 0,
    skipped: 0,
    dirty_skipped: [],
    pending_retries: 0,
    errors: [],
    duration_ms: 0,
  };

  await store.withLock(
    async () => {
      const failedPulls = loadJsonState<QueuedFailure>(store, failedKey);
      const dirtyDocs = loadJsonState<QueuedDirty>(store, dirtyKey);

      const summaries = [];
      let page = 1;
      while (true) {
        const res = await from.list(page);
        summaries.push(...res.data);
        if (!res.more) break;
        page += 1;
      }
      stats.listed = summaries.length;

      const seen = new Set<string>();
      for (const item of summaries) {
        const remoteId = String(item.id ?? "");
        if (!remoteId) continue;
        seen.add(remoteId);
        await syncItem(store, from, item, stats, failedPulls, dirtyDocs);
      }

      for (const row of store.listSourceDocs(from.source)) {
        if (seen.has(row.remote_id)) continue;
        try {
          store.markTrashed(row.doc_id, { reason: `Removed from ${from.folder}` });
          stats.removed += 1;
          delete failedPulls[row.remote_id];
          delete dirtyDocs[row.remote_id];
        } catch (err) {
          if (err instanceof DirtyDocError) recordDirty(err, row.remote_id, dirtyDocs, stats);
          else throw err;
        }
      }

      saveJsonState(store, failedKey, failedPulls);
      saveJsonState(store, dirtyKey, dirtyDocs);
      stats.pending_retries = Object.keys(failedPulls).length;
    },
    { timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS },
  );

  stats.duration_ms = Number((performance.now() - t0).toFixed(2));
  return stats;
}
