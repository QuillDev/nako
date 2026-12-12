/** Doc sync orchestrator: cycle health, logging, configuration detection, and Drive + ERP coordination. */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildErpBackend, DEFAULT_ERP_SERVER_NAME, type ErpContextBackend } from "./erp.ts";
import { googleTokenPath, RealGoogleBackend, type GoogleBackend } from "./google.ts";
import { resolveDocStoreRoot } from "../../../../agent/src/docs/index-reader.ts";
import { DocStore } from "../../../../agent/src/docs/store.ts";
import { syncGoogleAccount } from "./sync-drive.ts";
import { syncErpContext } from "./sync-erp.ts";
import {
  DEFAULT_ALERT_COOLDOWN_S,
  DEFAULT_ALERT_THRESHOLD,
  DEFAULT_LOCK_TIMEOUT_MS,
  MAX_SYNC_LOG_BYTES,
  type DocSyncCycleResult,
  type DriveSyncStats,
  type ErpSyncStats,
  type SyncAlert,
  type SyncHealthState,
} from "./sync-types.ts";

export {
  DEFAULT_ALERT_COOLDOWN_S,
  DEFAULT_ALERT_THRESHOLD,
  DEFAULT_LOCK_TIMEOUT_MS,
  MAX_SYNC_LOG_BYTES,
  SHEET_FORMULA_CELL_CAP,
  SHEET_PAGE_ROWS,
  type DirtySkippedItem,
  type DocSyncCycleResult,
  type DriveSyncStats,
  type ErpSyncStats,
  type SyncAlert,
  type SyncHealthState,
  type SyncItemError,
} from "./sync-types.ts";
export { pullDriveFile, syncGoogleAccount } from "./sync-drive.ts";
export { pullErpDoc, syncErpContext } from "./sync-erp.ts";

export function loadSyncHealth(storeRoot: string): SyncHealthState {
  const path = join(storeRoot, "sync_health.json");
  const fallback: SyncHealthState = { consecutive_failures: 0, last_alert_ts: 0, alerting: false, last_error: "" };
  if (!existsSync(path)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SyncHealthState>;
    return {
      consecutive_failures: Number(parsed.consecutive_failures ?? 0),
      last_alert_ts: Number(parsed.last_alert_ts ?? 0),
      alerting: Boolean(parsed.alerting),
      last_error: String(parsed.last_error ?? ""),
      ...(parsed.last_sync_at ? { last_sync_at: parsed.last_sync_at } : {}),
      ...(parsed.last_success_at ? { last_success_at: parsed.last_success_at } : {}),
    };
  } catch {
    return fallback;
  }
}

function saveSyncHealth(storeRoot: string, state: SyncHealthState): void {
  mkdirSync(storeRoot, { recursive: true });
  const path = join(storeRoot, "sync_health.json");
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function appendSyncLog(storeRoot: string, entry: Record<string, unknown>): void {
  const logPath = join(storeRoot, "sync.log");
  try {
    if (existsSync(logPath) && statSync(logPath).size > MAX_SYNC_LOG_BYTES) {
      renameSync(logPath, join(storeRoot, "sync.log.1"));
    }
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Logging failure never fails a sync cycle.
  }
}

/** Whether a profile has doc-store config or Drive/ERP credentials worth running background sync for. */
export function hasDocSyncConfigured(
  profileHome: string,
  options: { env?: Record<string, string | undefined>; erpServerName?: string } = {},
): boolean {
  const env = options.env ?? process.env;
  const storeRoot = resolveDocStoreRoot(profileHome, env);
  if (existsSync(join(storeRoot, "config.json"))) return true;
  if (existsSync(join(profileHome, "google_token.json"))) return true;
  const gdir = join(profileHome, "google_tokens");
  if (existsSync(gdir)) {
    try {
      if (readdirSync(gdir).some((f) => f.endsWith(".json") && !f.endsWith(".client.json") && !f.endsWith(".pending.json"))) {
        return true;
      }
    } catch {
      // Ignore unreadable dir.
    }
  }
  const erpServer = options.erpServerName || DEFAULT_ERP_SERVER_NAME;
  if (env.NAKO_ERP_TOKEN?.trim()) return true;
  return existsSync(join(profileHome, "mcp-tokens", `${erpServer}.json`));
}

export type DocSyncCycleOptions = {
  profileHome: string;
  env?: Record<string, string | undefined>;
  bootstrap?: boolean;
  account?: string;
  driveOnly?: boolean;
  erpOnly?: boolean;
  erpServerName?: string;
  erpApiUrl?: string;
  lockTimeoutMs?: number;
  alertThreshold?: number;
  alertCooldownSeconds?: number;
  nowMs?: () => number;
  createGoogleBackend?: (account: string) => GoogleBackend | null;
  createErpBackend?: () => { backend: ErpContextBackend | null; reason: string };
};

function resolveGoogleBackendForAccount(
  options: DocSyncCycleOptions,
  acct: string,
  warnings: string[],
): GoogleBackend | null {
  if (options.createGoogleBackend) {
    const backend = options.createGoogleBackend(acct);
    if (!backend) warnings.push(`${acct}: Google backend unavailable`);
    return backend;
  }
  const tokenFile = googleTokenPath(options.profileHome, acct === "default" ? null : acct);
  if (!existsSync(tokenFile)) {
    warnings.push(`${acct}: missing token file at ${tokenFile}`);
    return null;
  }
  return new RealGoogleBackend(options.profileHome, acct === "default" ? null : acct);
}

async function syncConfiguredDriveAccounts(
  store: DocStore,
  options: DocSyncCycleOptions,
  lockTimeoutMs: number,
  warnings: string[],
  errors: string[],
): Promise<DriveSyncStats[]> {
  if (options.erpOnly) return [];
  const cfg = store.loadConfig();
  const accounts = options.account ? [options.account] : Object.keys(cfg.accounts);
  const accountsResult: DriveSyncStats[] = [];

  for (const acct of accounts) {
    const backend = resolveGoogleBackendForAccount(options, acct, warnings);
    if (!backend) continue;
    try {
      const res = await syncGoogleAccount(store, backend, acct, { bootstrap: options.bootstrap, lockTimeoutMs });
      accountsResult.push(res);
      if (res.dirty_skipped.length > 0) warnings.push(`${acct}: ${res.dirty_skipped.length} dirty doc(s) skipped`);
      if (res.errors.length > 0) {
        errors.push(`${acct}: ${res.errors.length} file error(s), first=${(res.errors[0]?.error ?? "").slice(0, 120)}`);
      }
    } catch (err) {
      errors.push(`${acct}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    }
  }
  return accountsResult;
}

async function syncConfiguredErp(
  store: DocStore,
  options: DocSyncCycleOptions,
  env: Record<string, string | undefined>,
  lockTimeoutMs: number,
  warnings: string[],
  errors: string[],
): Promise<ErpSyncStats | null> {
  if (options.driveOnly) return null;
  const built = options.createErpBackend
    ? options.createErpBackend()
    : buildErpBackend(options.profileHome, { env, serverName: options.erpServerName, apiUrl: options.erpApiUrl });
  if (!built.backend) {
    warnings.push(`erp_context: skipped (${built.reason})`);
    return null;
  }
  try {
    const res = await syncErpContext(store, built.backend, { lockTimeoutMs });
    if (res.dirty_skipped.length > 0) warnings.push(`erp_context: ${res.dirty_skipped.length} dirty doc(s) skipped`);
    if (res.errors.length > 0) {
      errors.push(`erp_context: ${res.errors.length} error(s), first=${(res.errors[0]?.error ?? "").slice(0, 120)}`);
    }
    return res;
  } catch (err) {
    errors.push(`erp_context: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    return null;
  }
}

function updateCycleHealth(
  storeRoot: string,
  errors: string[],
  ts: string,
  nowSec: number,
  threshold: number,
  cooldownS: number,
): { health: SyncHealthState; alert: SyncAlert | null } {
  const health = loadSyncHealth(storeRoot);
  health.last_sync_at = ts;
  let alert: SyncAlert | null = null;

  if (errors.length > 0) {
    health.consecutive_failures += 1;
    health.last_error = errors.join("; ").slice(0, 400);
    if (health.consecutive_failures >= threshold && nowSec - health.last_alert_ts >= cooldownS) {
      health.last_alert_ts = nowSec;
      health.alerting = true;
      alert = {
        kind: "failed",
        message: `doc sync failed ${health.consecutive_failures} times in a row: ${health.last_error}`,
      };
    }
  } else {
    const wasAlerting = health.alerting;
    health.consecutive_failures = 0;
    health.last_error = "";
    health.alerting = false;
    health.last_success_at = ts;
    if (wasAlerting) alert = { kind: "recovered", message: "doc sync recovered and is healthy again." };
  }
  saveSyncHealth(storeRoot, health);
  return { health, alert };
}

export async function runDocSyncCycle(options: DocSyncCycleOptions): Promise<DocSyncCycleResult> {
  const env = options.env ?? process.env;
  const store = DocStore.forProfile(options.profileHome, env);
  store.ensureInitialized();
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const nowMs = options.nowMs ?? (() => Date.now());

  const warnings: string[] = [];
  const errors: string[] = [];
  const accountsResult = await syncConfiguredDriveAccounts(store, options, lockTimeoutMs, warnings, errors);
  const erpResult = await syncConfiguredErp(store, options, env, lockTimeoutMs, warnings, errors);

  const ts = new Date(nowMs()).toISOString();
  appendSyncLog(store.root, {
    ts,
    accounts: accountsResult,
    warnings,
    errors,
    ...(erpResult ? { erp_context: erpResult } : {}),
  });

  const { health, alert } = updateCycleHealth(
    store.root,
    errors,
    ts,
    nowMs() / 1000,
    options.alertThreshold ?? DEFAULT_ALERT_THRESHOLD,
    options.alertCooldownSeconds ?? DEFAULT_ALERT_COOLDOWN_S,
  );
  return { ts, accounts: accountsResult, erp_context: erpResult, warnings, errors, health, alert };
}
