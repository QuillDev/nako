import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import type { SessionStore } from "../db/sessions.ts";
import { claudeAccountId } from "../providers/claude-logins.ts";
import { canonicalProviderId, type CatalogModel, contextWindowFor, fallbackModels } from "../providers/registry.ts";
import type { AgentFacadeOptions, ProfileContext } from "./profile-context.ts";

const TTL = 6 * 60 * 60 * 1000;
const RETRY = 60_000;
const savedCatalog = z.object({
  expires: z.number(),
  models: z.array(z.object({
    id: z.string().min(1), name: z.string(), contextWindow: z.number().int().positive(),
    efforts: z.array(z.string()), speeds: z.array(z.string()),
  })).nonempty(),
});

type Entry = { expires: number; models?: CatalogModel[]; refresh?: Promise<void> };
type Read = "list" | "force" | "cached";

/** Profiles share provider logins. Never store a credential or reuse a different account's models. */
export class ModelCatalog {
  readonly #entries = new Map<string, Entry | Promise<Entry>>();

  constructor(private readonly store: SessionStore, private readonly baseUrls: AgentFacadeOptions["baseUrls"]) {}

  #key(ctx: ProfileContext, provider: string) {
    const cred = ctx.auth.peek(provider);
    if (!cred) return null;
    const account = provider === "claude-subscription" && !cred.source.startsWith("env:")
      ? claudeAccountId(dirname(cred.source)) : undefined;
    const identity = cred.kind === "oauth" ? cred.accountId ?? account ?? cred.accessToken
      : cred.kind === "api-key" ? cred.apiKey : cred.command;
    const hash = createHash("sha256").update(JSON.stringify([this.baseUrls?.[provider], identity])).digest("hex");
    return `model_catalog:${provider}:${hash}`;
  }

  async #load(key: string): Promise<Entry> {
    const raw = await this.store.getKv(key);
    return raw ? savedCatalog.parse(JSON.parse(raw)) : { expires: 0 };
  }

  async #refresh(ctx: ProfileContext, provider: string, key: string, entry: Entry) {
    const models = await ctx.registry.listModels(provider).catch(() => []);
    if (!models.length || this.#key(ctx, provider) !== key) {
      entry.expires = Math.max(entry.expires, Date.now() + RETRY);
      return;
    }
    entry.models = models;
    entry.expires = Date.now() + TTL;
    await this.store.setKv(key, JSON.stringify({ models, expires: entry.expires })).catch(() => undefined);
  }

  async list(ctx: ProfileContext, provider: string, read: Read = "list"): Promise<CatalogModel[]> {
    const key = this.#key(ctx, provider);
    if (!key) return fallbackModels(provider);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = this.#load(key).catch(() => ({ expires: 0 }));
      this.#entries.set(key, entry);
    }
    if (entry instanceof Promise) {
      entry = await entry;
      this.#entries.set(key, entry);
      if (this.#key(ctx, provider) !== key) return fallbackModels(provider);
    }
    // A chat never waits for discovery or starts an unrelated provider CLI on a cold cache.
    if (read === "force" || (Date.now() >= entry.expires && (read !== "cached" || entry.models))) {
      entry.refresh ??= this.#refresh(ctx, provider, key, entry).finally(() => { entry.refresh = undefined; });
      if (read !== "cached") {
        await entry.refresh;
        if (this.#key(ctx, provider) !== key) return fallbackModels(provider);
      }
    }
    return entry.models ?? fallbackModels(provider);
  }

  async options(ctx: ProfileContext, provider: string, model: string, read: Read = "cached") {
    const rows = await this.list(ctx, canonicalProviderId(provider), read);
    const match = rows.find(row => row.id === model);
    return { efforts: match?.efforts ?? [], speeds: match?.speeds ?? [], contextWindow: match?.contextWindow ?? contextWindowFor(model) };
  }
}
