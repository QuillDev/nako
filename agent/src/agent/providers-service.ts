/** Provider status, API key management, plan usage reporting, and reset redemption. */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { accountSettings, claudeInfo } from "../providers/accounts.ts";
import type { UsageWindow } from "../providers/claude-pool.ts";
import { claudeResetLogin } from "../providers/claude-resets.ts";
import { type CustomProvider, CustomProviderInput, customSlug, providerSecret } from "../providers/custom.ts";
import { canonicalProviderId } from "../providers/registry.ts";
import { agyAccount } from "../providers/signin.ts";
import { agyUsage, codexResetAccount, codexUsage, elevenLabsUsage, openRouterUsage, redeemCodexReset } from "../providers/usage.ts";
import type { ModelCatalog } from "./model-catalog.ts";
import type { CoreRuntime } from "./runtime.ts";
import type { AgentFacadeOptions, ContextAccess } from "./profile-context.ts";

const PROVIDER_META: Record<
  string,
  { description: string; kind: "key" | "signin" | "cli"; envVar: string; envVars: string[]; signupUrl: string; command: string }
> = {
  "claude-subscription": {
    description: "Claude Max / Pro subscription OAuth credentials",
    kind: "signin",
    envVar: "",
    envVars: [],
    signupUrl: "https://claude.ai",
    command: "claude login",
  },
  anthropic: {
    description: "Anthropic Messages API",
    kind: "key",
    envVar: "ANTHROPIC_API_KEY",
    envVars: ["ANTHROPIC_API_KEY"],
    signupUrl: "https://console.anthropic.com",
    command: "",
  },
  "openai-codex": {
    description: "ChatGPT / Codex subscription OAuth",
    kind: "signin",
    envVar: "",
    envVars: [],
    signupUrl: "https://chatgpt.com",
    command: "codex login",
  },
  openai: {
    description: "OpenAI Responses API",
    kind: "key",
    envVar: "OPENAI_API_KEY",
    envVars: ["OPENAI_API_KEY"],
    signupUrl: "https://platform.openai.com/api-keys",
    command: "",
  },
  openrouter: {
    description: "OpenRouter unified model gateway",
    kind: "key",
    envVar: "OPENROUTER_API_KEY",
    envVars: ["OPENROUTER_API_KEY"],
    signupUrl: "https://openrouter.ai/keys",
    command: "",
  },
  fireworks: {
    description: "Fireworks Nexus Auto",
    kind: "key",
    envVar: "FIREWORKS_API_KEY",
    envVars: ["FIREWORKS_API_KEY"],
    signupUrl: "https://nexus.fireworks.ai/settings/api-keys",
    command: "",
  },
  gemini: {
    description: "Google Gemini API",
    kind: "key",
    envVar: "GEMINI_API_KEY",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    signupUrl: "https://aistudio.google.com/apikey",
    command: "",
  },
  antigravity: {
    description: "Google Antigravity CLI (agy)",
    kind: "cli",
    envVar: "",
    envVars: [],
    signupUrl: "https://antigravity.google",
    command: "agy",
  },
};

/** ElevenLabs reads replies aloud; its key lives in the profile's vault, where the portal's voice reads it. */
const ELEVENLABS = {
  slug: "elevenlabs",
  label: "ElevenLabs",
  description: "ElevenLabs text to speech, for reading replies aloud",
  kind: "key" as const,
  command: "",
  env_var: "ELEVENLABS_API_KEY",
  env_vars: ["ELEVENLABS_API_KEY"],
  signup_url: "https://elevenlabs.io/app/settings/api-keys",
};

function updateDotEnv(envPath: string, key: string, value: string | null): void {
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8").split(/\r?\n/) : [];
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}=`);
  const kept = existing.filter((line) => !matcher.test(line));
  if (value !== null) {
    const safe = /[\s#"'\\]/.test(value) ? JSON.stringify(value) : value;
    kept.push(`${key}=${safe}`);
  }
  const text = `${kept.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n")}\n`;
  const tmp = `${envPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, envPath);
}

type UsageAccount = { label: string; windows: UsageWindow[]; note: string | null };

export class ProvidersService {
  readonly #runtime: CoreRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #access: ContextAccess;
  readonly #pendingResets = new Set<string>();

  constructor(runtime: CoreRuntime, options: AgentFacadeOptions, access: ContextAccess, private readonly catalog: ModelCatalog) {
    this.#runtime = runtime;
    this.#options = options;
    this.#access = access;
  }

  /** List configured sections without probing them, read one section, or serve the full page to older clients. */
  async usage(profile: string, requested?: string) {
    const ctx = await this.#access.getContext(profile);
    const { fetch: fetchImpl = fetch, baseUrls } = this.#options;
    const sections: { provider: string; label: string; load: () => Promise<UsageAccount[]> }[] = [];
    const claude = ctx.auth.claudeCredentials();
    if (claude.length) sections.push({
      provider: "claude-subscription", label: "Claude subscription",
      load: () => Promise.all(claude.map(async credential => {
        // A model-scoped cap (Fable's own week) never says whether the account itself is out.
        const windows = (await ctx.registry.claude.pool.windows(credential)).filter(window => !window.scope)
          .map(({ label, used_percent, resets_at }) => ({ label, used_percent, resets_at }));
        const dir = dirname(credential.source);
        const label = credential.source.startsWith("env:") ? "Claude" : claudeInfo(dir, basename(dir)).account.label;
        const login = claudeResetLogin(credential, ctx.config, ctx.env);
        const resets = login ? await ctx.claudeResets.availability(login) : undefined;
        return Object.assign({ label, windows, note: windows.length ? null : "Usage could not be read from Claude Code" }, resets && { resets });
      })),
    });
    if (ctx.auth.peek("openai-codex")) sections.push({
      provider: "openai-codex", label: "ChatGPT (Codex)",
      load: async () => {
        const credential = await ctx.auth.resolve("openai-codex");
        const account = await codexUsage(credential, fetchImpl, baseUrls?.["openai-codex"]);
        return [{ label: "", ...account, note: account.windows.length || account.credits ? null : "Usage could not be read from ChatGPT" }];
      },
    });
    const agy = ctx.auth.peek("antigravity");
    if (agy?.kind === "cli") sections.push({
      provider: "antigravity", label: "Antigravity", load: async () => [await agyUsage(agy.command)],
    });
    const routerKey = ctx.auth.peek("openrouter");
    if (routerKey) sections.push({
      provider: "openrouter", label: "OpenRouter", load: async () => [await openRouterUsage(routerKey, fetchImpl, baseUrls?.openrouter)],
    });
    const voiceKey = this.#runtime.vault(profile).get(ELEVENLABS.env_var);
    if (voiceKey) sections.push({
      provider: "elevenlabs", label: "ElevenLabs", load: async () => [await elevenLabsUsage(voiceKey, fetchImpl, baseUrls?.elevenlabs)],
    });
    if (requested === "list") return sections.map(({ provider, label }) => ({ provider, label, accounts: [] }));
    const selected = requested ? sections.filter(section => section.provider === requested) : sections;
    return Promise.all(selected.map(async ({ provider, label, load }) => {
      const accounts = await load().catch(() => [{ label: "", windows: [], note: `Usage could not be read from ${label}` }]);
      return { provider, label, accounts };
    }));
  }

  async useReset(profile: string, provider: string, account: string, force: boolean, grant: string) {
    const key = JSON.stringify([provider, account]);
    if (this.#pendingResets.has(key)) throw new Error("A reset request is already in progress for this account");
    this.#pendingResets.add(key);
    try {
      const ctx = await this.#access.getContext(profile);
      if (provider === "openai-codex") {
        const credential = await ctx.auth.resolve(provider);
        if (credential.kind !== "oauth" || codexResetAccount(credential) !== account || grant) throw new Error("Refresh usage and select the current ChatGPT account");
        return await redeemCodexReset(credential, this.#options.fetch ?? fetch, this.#options.baseUrls?.[provider], force);
      }
      if (provider !== "claude-subscription") throw new Error("This provider does not support usage resets");
      const accounts = ctx.auth.claudeCredentials().map(c => ({ source: c.source, login: claudeResetLogin(c, ctx.config, ctx.env) }));
      const selected = accounts.find(({ login }) => login?.key === account);
      if (!selected?.login) throw new Error("Refresh usage and select a linked Claude account");
      const result = await ctx.claudeResets.redeem(selected.login, grant);
      ctx.registry.claude.pool.invalidateAccount(selected.source);
      return result;
    } finally {
      this.#pendingResets.delete(key);
    }
  }

  async providers(profile: string): Promise<unknown[]> {
    const ctx = await this.#access.getContext(profile);
    const voice = this.#runtime.vault(profile).about(ELEVENLABS.env_var) !== null;
    const agy = ctx.auth.peek("antigravity");
    const account = agy?.kind === "cli" ? await agyAccount(agy.command) : null;
    return [
      ...ctx.registry.status().map((s) => {
        const meta = PROVIDER_META[s.id];
        return Object.assign({
          slug: s.id,
          label: s.label,
          description: meta?.description ?? s.label,
          kind: meta?.kind ?? "key",
          command: meta?.command ?? "",
          connected: s.id === "antigravity" ? account !== null : s.configured,
          ...(s.id === "antigravity" && account ? { accounts: [account] } : {}),
          source: s.source ?? "",
          env_var: meta?.envVar ?? "",
          env_vars: meta?.envVars ?? [],
          signup_url: meta?.signupUrl ?? "",
        }, accountSettings(this.#runtime.rootHome, s.id));
      }),
      ...(ctx.config.custom_providers ?? []).map(p => ({
        slug: p.slug, label: p.label, base_url: p.base_url, models: p.models, icon: p.icon,
        kind: "custom", connected: true, has_key: Boolean(ctx.registry.customKey(p)),
      })),
      { ...ELEVENLABS, connected: voice, source: voice ? ELEVENLABS.env_var : "" },
    ];
  }

  async setCustomProvider(profile: string, body: unknown) {
    const parsed = CustomProviderInput.safeParse(body);
    if (!parsed.success) throw new Error("Check the provider name, HTTP(S) base URL, API key, model IDs and PNG icon.");
    const { slug, api_key, ...fields } = parsed.data;
    const ctx = await this.#access.getContext(profile);
    const old = slug ? ctx.registry.custom(slug) : undefined;
    if (slug && !old) throw new Error("Provider not found");
    if (old?.key_id && old.base_url !== fields.base_url && api_key === undefined) {
      throw new Error("Re-enter or clear the API key when changing the base URL.");
    }
    const next: CustomProvider = {
      ...fields, models: [...new Set(fields.models)], slug: slug ?? `custom-${randomBytes(10).toString("hex")}`,
      key_id: api_key === undefined ? old?.key_id : api_key ? randomUUID() : undefined,
    };
    const key = api_key ?? ctx.registry.customKey(next);
    await this.catalog.discover(ctx, next, key);
    const vault = this.#runtime.vault(profile);
    if (api_key) vault.put(providerSecret(next), api_key, { note: `API key for ${next.label}`, origin: "you" });
    try {
      await this.#runtime.config.update(profile, draft => {
        const providers = draft.custom_providers ??= [];
        const index = providers.findIndex(p => p.slug === next.slug);
        if (JSON.stringify(providers[index]) !== JSON.stringify(old)) throw new Error("Provider changed. Reload and try again.");
        if (index < 0) providers.push(next);
        else providers[index] = next;
      });
    } catch (error) {
      if (api_key) vault.remove(providerSecret(next));
      throw error;
    }
    if (old?.key_id && old.key_id !== next.key_id) vault.remove(providerSecret(old));
    this.#runtime.emit("providers_changed");
  }

  async setProviderKey(profile: string, slug: string, value: string): Promise<void> {
    if (slug === ELEVENLABS.slug) {
      if (!value.trim()) throw new Error("API key cannot be empty");
      this.#runtime.vault(profile).put(ELEVENLABS.env_var, value.trim(), { note: "ElevenLabs key for reading replies aloud", origin: "you" });
      this.#runtime.emit("secrets_changed");
      this.#runtime.emit("providers_changed");
      return;
    }
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.kind !== "key" || !meta.envVar) {
      throw new Error(`Provider "${slug}" does not take an API key`);
    }
    if (!value.trim()) throw new Error("API key cannot be empty");
    updateDotEnv(join(this.#runtime.rootHome, ".env"), meta.envVar, value.trim());
    this.#access.reloadAuth();
    this.#runtime.emit("providers_changed");
  }

  async removeProviderKey(profile: string, slug: string): Promise<void> {
    if (customSlug.test(slug)) {
      let removed: CustomProvider | undefined;
      await this.#runtime.config.update(profile, draft => {
        removed = draft.custom_providers?.find(p => p.slug === slug);
        if (!removed) throw new Error("Provider not found");
        draft.custom_providers = draft.custom_providers?.filter(p => p.slug !== slug);
        if (draft.model?.provider === slug) {
          delete draft.model.provider;
          delete draft.model.default;
        }
      });
      if (removed?.key_id) this.#runtime.vault(profile).remove(providerSecret(removed));
      this.#runtime.emit("providers_changed");
      return;
    }
    if (slug === ELEVENLABS.slug) {
      this.#runtime.vault(profile).remove(ELEVENLABS.env_var);
      this.#runtime.emit("secrets_changed");
      this.#runtime.emit("providers_changed");
      return;
    }
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.envVars.length === 0) {
      throw new Error(`Provider "${slug}" does not store an API key`);
    }
    const envPath = join(this.#runtime.rootHome, ".env");
    for (const envVar of meta.envVars) updateDotEnv(envPath, envVar, null);
    this.#access.reloadAuth();
    this.#runtime.emit("providers_changed");
  }
}
