/**
 * Profile settings kept in the kv table so changes take effect on the next turn or message without
 * a restart.
 */
import {
  type AppConfig,
  AppConfigSchema,
  validateProfileName,
} from "../config/index.ts";
import type { SessionStore } from "./sessions.ts";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const key = (profile: string) => `config:${validateProfileName(profile)}`;

export function splitConfigPath(path: string): string[] {
  const segments = path.split(".");
  if (segments.length === 0 || segments.some((s) => !s || FORBIDDEN_KEYS.has(s))) {
    throw new Error(`Invalid config path "${path}"`);
  }
  return segments;
}

export function getConfigPath(config: AppConfig, path: string): unknown {
  let cur: unknown = config;
  for (const segment of splitConfigPath(path)) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

export function setConfigPath(config: AppConfig, path: string, value: unknown): AppConfig {
  const segments = splitConfigPath(path);
  const root = structuredClone(config) as Record<string, unknown>;
  let cur = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cur[seg];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segments.at(-1)!] = value;
  return AppConfigSchema.parse(root);
}

export function unsetConfigPath(config: AppConfig, path: string): { config: AppConfig; removed: boolean } {
  const segments = splitConfigPath(path);
  const root = structuredClone(config) as Record<string, unknown>;
  const trail: Array<{ obj: Record<string, unknown>; key: string }> = [];
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cur[seg];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      return { config, removed: false };
    }
    trail.push({ obj: cur, key: seg });
    cur = next as Record<string, unknown>;
  }
  const leaf = segments.at(-1)!;
  if (!Object.hasOwn(cur, leaf)) return { config, removed: false };
  delete cur[leaf];
  for (let i = trail.length - 1; i >= 0; i -= 1) {
    const { obj, key: k } = trail[i]!;
    const child = obj[k];
    if (child && typeof child === "object" && !Array.isArray(child) && Object.keys(child).length === 0) {
      delete obj[k];
    } else {
      break;
    }
  }
  return { config: AppConfigSchema.parse(root), removed: true };
}

export class ConfigStore {
  readonly #store: SessionStore;
  readonly #cache = new Map<string, { raw: string; config: AppConfig }>();
  readonly #writes = new Map<string, Promise<unknown>>();

  constructor(store: SessionStore) {
    this.#store = store;
  }

  async has(profile: string): Promise<boolean> {
    return (await this.#store.getKv(key(profile))) !== null;
  }

  async getStored(profile: string): Promise<AppConfig | null> {
    const name = validateProfileName(profile);
    const raw = await this.#store.getKv(key(name));
    if (raw === null) {
      this.#cache.delete(name);
      return null;
    }
    const cached = this.#cache.get(name);
    if (cached?.raw === raw) return cached.config;
    let config: AppConfig;
    try {
      const parsed = JSON.parse(raw) as unknown;
      config = AppConfigSchema.parse(parsed && typeof parsed === "object" ? parsed : {});
    } catch (error) {
      if (!cached) throw error;
      console.error(`config: database entry for profile "${name}" doesn't parse, keeping the last good copy`, error);
      return cached.config;
    }
    this.#cache.set(name, { raw, config });
    return config;
  }

  async get(profile: string): Promise<AppConfig> {
    return (await this.getStored(profile)) ?? {};
  }

  async set(profile: string, config: AppConfig): Promise<AppConfig> {
    const name = validateProfileName(profile);
    const validated = AppConfigSchema.parse(config);
    const raw = JSON.stringify(validated);
    await this.#store.setKv(key(name), raw);
    this.#cache.set(name, { raw, config: validated });
    return validated;
  }

  async update(profile: string, mutate: (draft: AppConfig) => AppConfig | void): Promise<AppConfig> {
    const name = validateProfileName(profile);
    const prev = this.#writes.get(name) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      const base = (await this.getStored(name)) ?? {};
      const draft = structuredClone(base);
      const returned = mutate(draft);
      return this.set(name, returned ?? draft);
    });
    this.#writes.set(name, run);
    try {
      return await run;
    } finally {
      if (this.#writes.get(name) === run) this.#writes.delete(name);
    }
  }
}
