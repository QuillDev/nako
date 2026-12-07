/** Provider status, API key management, plan usage reporting, and reset redemption. */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { accountSettings, claudeInfo } from "../providers/accounts.ts";
import { claudeResetLogin } from "../providers/claude-resets.ts";
import { canonicalProviderId } from "../providers/registry.ts";
import { agyUsage, codexResetAccount, codexUsage, elevenLabsUsage, openRouterUsage, redeemCodexReset } from "../providers/usage.ts";
import type { NakoRuntime } from "../runtime.ts";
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

export class ProvidersService {
  readonly #runtime: NakoRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #access: ContextAccess;
  readonly #pendingResets = new Set<string>();

  constructor(runtime: NakoRuntime, options: AgentFacadeOptions, access: ContextAccess) {
    this.#runtime = runtime;
    this.#options = options;
    this.#access = access;
  }

  async usage(profile: string) {
    const ctx = await this.#access.getContext(profile);
    const claude = Promise.all(ctx.auth.claudeCredentials().map(async credential => {
      // A model-scoped cap (Fable's own week) never says whether the account itself is out.
      const windows = (await ctx.registry.claude.pool.windows(credential)).filter(window => !window.scope)
        .map(({ label, used_percent, resets_at }) => ({ label, used_percent, resets_at }));
      const dir = dirname(credential.source);
      const label = credential.source.startsWith("env:") ? "Claude" : claudeInfo(dir, basename(dir)).account.label;
      const login = claudeResetLogin(credential, ctx.config, ctx.env);
      const resets = login ? await ctx.claudeResets.availability(login) : undefined;
      return Object.assign({ label, windows, note: windows.length ? null : "Usage could not be read from Claude Code" }, resets && { resets });
    }));
    const codex = ctx.auth.peek("openai-codex") ? ctx.auth.resolve("openai-codex")
      .then(credential => codexUsage(credential, this.#options.fetch ?? fetch, this.#options.baseUrls?.["openai-codex"]))
      .catch(() => ({ windows: [] })) : Promise.resolve(null);
    const agy = ctx.auth.peek("antigravity");
    const antigravity = agy?.kind === "cli" ? agyUsage(agy.command) : Promise.resolve(null);
    const routerKey = ctx.auth.peek("openrouter");
    const router = routerKey ? openRouterUsage(routerKey, this.#options.fetch ?? fetch, this.#options.baseUrls?.openrouter) : null;
    const voiceKey = this.#runtime.vault(profile).get(ELEVENLABS.env_var);
    const voice = voiceKey ? elevenLabsUsage(voiceKey, this.#options.fetch ?? fetch, this.#options.baseUrls?.elevenlabs) : null;
    const [claudeAccounts, codexAccount, agyWindows, routerAccount, voiceAccount] = await Promise.all([claude, codex, antigravity, router, voice]);
    const rows = [];
    if (claudeAccounts.length) rows.push({ provider: "claude-subscription", label: "Claude subscription", accounts: claudeAccounts });
    if (codexAccount) rows.push({ provider: "openai-codex", label: "ChatGPT (Codex)", accounts: [{ label: "", ...codexAccount,
      note: codexAccount.windows.length ? null : "Usage could not be read from ChatGPT" }] });
    if (agyWindows?.length) rows.push({ provider: "antigravity", label: "Antigravity", accounts: [{ label: "", windows: agyWindows, note: null }] });
    if (routerAccount) rows.push({ provider: "openrouter", label: "OpenRouter", accounts: [routerAccount] });
    if (voiceAccount) rows.push({ provider: "elevenlabs", label: "ElevenLabs", accounts: [voiceAccount] });
    return rows;
  }

  async useReset(profile: string, provider: string, account: string, force: boolean, grant: string) {
    const key = JSON.stringify([profile, provider, account]);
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
    return [
      ...ctx.registry.status().map((s) => {
        const meta = PROVIDER_META[s.id];
        return Object.assign({
          slug: s.id,
          label: s.label,
          description: meta?.description ?? s.label,
          kind: meta?.kind ?? "key",
          command: meta?.command ?? "",
          connected: s.configured,
          source: s.source ?? "",
          env_var: meta?.envVar ?? "",
          env_vars: meta?.envVars ?? [],
          signup_url: meta?.signupUrl ?? "",
        }, accountSettings(ctx.profileHome, s.id));
      }),
      { ...ELEVENLABS, connected: voice, source: voice ? ELEVENLABS.env_var : "" },
    ];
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
    updateDotEnv(join(this.#runtime.profileHome(profile), ".env"), meta.envVar, value.trim());
    await this.#access.reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async removeProviderKey(profile: string, slug: string): Promise<void> {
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
    const envPath = join(this.#runtime.profileHome(profile), ".env");
    for (const envVar of meta.envVars) updateDotEnv(envPath, envVar, null);
    await this.#access.reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }
}
