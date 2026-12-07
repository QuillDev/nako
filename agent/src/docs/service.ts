import { type AppConfig, liveProfileConfig, loadProfileEnv } from "../config/index.ts";
import { hasDocSyncConfigured, runDocSyncCycle, type DocSyncCycleOptions, type DocSyncCycleResult } from "./sync.ts";

export const DEFAULT_DOC_SYNC_INTERVAL_MS = 120_000;
const MIN_DOC_SYNC_INTERVAL_MS = 15_000;

export type DocSyncServiceOptions = {
  profile: string;
  profileHome: string;
  config?: () => Promise<AppConfig> | AppConfig;
  env?: Record<string, string | undefined>;
  intervalMs?: number;
  initialDelayMs?: number;
  onAlert?: (message: string, target: string) => void | Promise<void>;
  runCycle?: (options: DocSyncCycleOptions) => Promise<DocSyncCycleResult>;
};

export class DocSyncService {
  readonly profile: string;
  readonly profileHome: string;
  readonly #getConfig: (() => Promise<AppConfig> | AppConfig) | undefined;
  readonly #env: Record<string, string | undefined> | undefined;
  readonly #intervalMsOverride: number | undefined;
  readonly #initialDelayMs: number;
  readonly #onAlert: ((message: string, target: string) => void | Promise<void>) | undefined;
  readonly #runCycle: (options: DocSyncCycleOptions) => Promise<DocSyncCycleResult>;
  #running = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inflight: Promise<DocSyncCycleResult | null> | null = null;

  constructor(options: DocSyncServiceOptions) {
    this.profile = options.profile;
    this.profileHome = options.profileHome;
    this.#getConfig = options.config;
    this.#env = options.env;
    this.#intervalMsOverride = options.intervalMs;
    this.#initialDelayMs = options.initialDelayMs ?? 10_000;
    this.#onAlert = options.onAlert;
    this.#runCycle = options.runCycle ?? runDocSyncCycle;
  }

  #effectiveEnv(): Record<string, string | undefined> {
    return this.#env ?? { ...loadProfileEnv(this.profileHome), ...process.env };
  }

  async #docsConfig() {
    const config = this.#getConfig ? await this.#getConfig() : liveProfileConfig(this.profileHome);
    return config.docs;
  }

  #enabled(cfg: AppConfig["docs"]): boolean {
    const env = this.#effectiveEnv();
    if (env.NAKO_DOC_SYNC === "0" || env.NAKO_DOC_SYNC === "false") return false;
    return cfg?.sync_enabled !== false;
  }

  #intervalMs(cfg: AppConfig["docs"]): number {
    if (this.#intervalMsOverride !== undefined) return Math.max(10, this.#intervalMsOverride);
    const env = this.#effectiveEnv();
    const envSec = env.NAKO_DOC_SYNC_INTERVAL_S ? Number(env.NAKO_DOC_SYNC_INTERVAL_S) : Number.NaN;
    if (Number.isFinite(envSec) && envSec > 0) return Math.max(MIN_DOC_SYNC_INTERVAL_MS, envSec * 1000);
    const cfgSec = cfg?.sync_interval_seconds;
    if (typeof cfgSec === "number" && Number.isFinite(cfgSec) && cfgSec > 0) {
      return Math.max(MIN_DOC_SYNC_INTERVAL_MS, cfgSec * 1000);
    }
    return DEFAULT_DOC_SYNC_INTERVAL_MS;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(this.#initialDelayMs);
  }

  stop(): void {
    this.#running = false;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  get active(): boolean {
    return this.#inflight !== null;
  }

  #schedule(delayMs: number): void {
    if (!this.#running) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.tick().finally(async () => {
        const cfg = await this.#docsConfig().catch(() => undefined);
        this.#schedule(this.#intervalMs(cfg));
      });
    }, delayMs);
    this.#timer.unref?.();
  }

  async tick(options: { force?: boolean; bootstrap?: boolean } = {}): Promise<DocSyncCycleResult | null> {
    if (this.#inflight) return this.#inflight;
    const cfg = await this.#docsConfig();
    if (!options.force && !this.#enabled(cfg)) return null;
    const env = this.#effectiveEnv();
    if (!options.force && !hasDocSyncConfigured(this.profileHome, { env, erpServerName: cfg?.erp_server })) {
      return null;
    }

    const job = (async () => {
      const result = await this.#runCycle({
        profileHome: this.profileHome,
        env,
        bootstrap: options.bootstrap,
        erpServerName: cfg?.erp_server,
        erpApiUrl: cfg?.erp_api_url,
      });
      if (result.alert) {
        const target = cfg?.alert_target?.trim() || "portal:inbox";
        if (this.#onAlert) {
          try {
            await this.#onAlert(result.alert.message, target);
          } catch (err) {
            console.error(`docs: failed to deliver sync alert to ${target}:`, err);
          }
        } else {
          console.warn(`docs: ${result.alert.message}`);
        }
      }
      return result;
    })();

    this.#inflight = job;
    try {
      return await job;
    } catch (err) {
      console.error(`docs: sync tick failed for profile ${this.profile}:`, err);
      return null;
    } finally {
      if (this.#inflight === job) this.#inflight = null;
    }
  }
}
