/** Provider catalog, status for Portal, client construction, and the primary → fallback route chain. */
import { type ClaudeAccountStore, ClaudeCliClient } from "./claude-cli.ts";
import type { ClaudePool } from "./claude-pool.ts";
import type { AppConfig } from "../config/index.ts";
import { AnthropicClient, type CredentialSource } from "./anthropic.ts";
import type { AuthLoader, Credential } from "./auth.ts";
import { AntigravityClient, GeminiClient, listAgyModels } from "./gemini.ts";
import { type FetchLike, isRetryableProviderError } from "./http.ts";
import { FIREWORKS_BASE_URL, OPENROUTER_BASE_URL, OpenAIChatClient, OpenAIResponsesClient } from "./openai.ts";
import type { CompletionRequest, ProviderClient, StreamEvent } from "./types.ts";

export type ModelInfo = { id: string; name: string; contextWindow: number };

export type ProviderDescriptor = {
  id: string;
  label: string;
  aliases: string[];
  models: ModelInfo[];
};

export const DEFAULT_CONTEXT_WINDOW = 200_000;

const m = (id: string, name: string, contextWindow: number): ModelInfo => ({ id, name, contextWindow });

const CLAUDE_MODELS = [
  m("claude-opus-5-5", "Claude Opus 5.5", 1_000_000),
  m("claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000),
  m("claude-haiku-5-5", "Claude Haiku 5.5", 1_000_000),
  m("claude-fable-5-2", "Claude Fable 5.2", 1_000_000),
  m("claude-opus-5", "Claude Opus 5", 1_000_000),
  m("claude-haiku-4-5-20251001", "Claude Haiku 4.5", 200_000),
];

const CODEX_MODELS = [
  m("gpt-6.2-sol", "GPT-6.2 Sol", 500_000),
  m("gpt-6.3-astra", "GPT-6.3 Astra", 272_000),
  m("gpt-6.2-astra", "GPT-6.2 Astra", 272_000),
  m("gpt-6-sol", "GPT-6 Sol", 400_000),
  m("gpt-6-luna", "GPT-6 Luna", 400_000),
  m("gpt-5.6-sol", "GPT-5.6 Sol", 400_000),
  m("gpt-5.6-terra", "GPT-5.6 Terra", 400_000),
  m("gpt-5.6-luna", "GPT-5.6 Luna", 400_000),
  m("gpt-5.5", "GPT-5.5", 400_000),
  m("gpt-5.4", "GPT-5.4", 400_000),
  m("gpt-5.4-mini", "GPT-5.4 mini", 400_000),
];

export const PROVIDERS: ProviderDescriptor[] = [
  { id: "claude-subscription", label: "Claude subscription", aliases: ["claude-subscription-directsdk-experimental", "claude-code"], models: [...CLAUDE_MODELS,
    m("claude-opus-5-5[1m]", "Claude Opus 5.5 (1M)", 1_000_000),
    m("claude-fable-5-2[1m]", "Claude Fable 5.2 (1M)", 1_000_000),
  ] },
  { id: "anthropic", label: "Anthropic API", aliases: [], models: CLAUDE_MODELS },
  { id: "openai-codex", label: "ChatGPT (Codex)", aliases: ["codex"], models: CODEX_MODELS },
  { id: "openai", label: "OpenAI API", aliases: [], models: CODEX_MODELS },
  { id: "openrouter", label: "OpenRouter", aliases: [], models: [] },
  { id: "fireworks", label: "Fireworks Nexus", aliases: ["nexus", "fireworks-nexus"], models: [m("auto", "Nexus Auto", DEFAULT_CONTEXT_WINDOW)] },
  {
    id: "gemini",
    label: "Gemini API",
    aliases: ["google"],
    models: [m("gemini-3-pro-preview", "Gemini 3 Pro", 1_048_576), m("gemini-2.5-pro", "Gemini 2.5 Pro", 1_048_576), m("gemini-2.5-flash", "Gemini 2.5 Flash", 1_048_576)],
  },
  { id: "antigravity", label: "Antigravity (agy)", aliases: ["antigravity-oauth", "google-antigravity", "agy-oauth"], models: [] },
];

export function canonicalProviderId(id: string): string {
  const lower = id.trim().toLowerCase();
  return PROVIDERS.find((p) => p.id === lower || p.aliases.includes(lower))?.id ?? lower;
}

export function contextWindowFor(model: string): number {
  const base = model.replace(/\[1m\]$/, "");
  for (const provider of PROVIDERS) {
    const hit = provider.models.find((x) => x.id === base);
    if (hit) return hit.contextWindow;
  }
  return model.endsWith("[1m]") ? 1_000_000 : DEFAULT_CONTEXT_WINDOW;
}

export type ProviderStatus = {
  id: string;
  label: string;
  configured: boolean;
  authKind: Credential["kind"] | null;
  /** Where the credential came from (env var name or file path), never the value. */
  source: string | null;
  expiresAt: number | null;
  refreshable: boolean;
  models: ModelInfo[];
};

export type ModelRoute = { provider: string; model: string; client: ProviderClient };

export type RegistryOptions = {
  auth: AuthLoader;
  claudeAccountStore?: ClaudeAccountStore;
  claudePool?: ClaudePool;
  config?: AppConfig;
  fetch?: FetchLike;
  /** Per-provider base URL overrides (tests, proxies). */
  baseUrls?: Partial<Record<string, string>>;
};

function httpBaseUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//.test(value) ? value : undefined;
}

export class ProviderRegistry {
  readonly #auth: AuthLoader;
  readonly claude: ClaudeCliClient;
  #agy: { command: string; client: AntigravityClient } | undefined;
  #config: AppConfig;
  readonly #fetch: FetchLike | undefined;
  readonly #baseUrls: Partial<Record<string, string>>;

  constructor(options: RegistryOptions) {
    this.#auth = options.auth;
    this.claude = new ClaudeCliClient(options.auth, "claude", options.claudeAccountStore, options.claudePool);
    this.#config = options.config ?? {};
    this.#fetch = options.fetch;
    this.#baseUrls = options.baseUrls ?? {};
  }

  /** Routes built after this follow the new `model:` and `fallback_model:`. */
  useConfig(config: AppConfig): void {
    this.#config = config;
  }

  status(): ProviderStatus[] {
    return PROVIDERS.map((p) => {
      const cred = this.#auth.peek(p.id);
      return {
        id: p.id,
        label: p.label,
        configured: cred !== null,
        authKind: cred?.kind ?? null,
        source: cred?.source ?? null,
        expiresAt: cred?.kind === "oauth" ? (cred.expiresAt ?? null) : null,
        refreshable: cred?.kind === "oauth" && Boolean(cred.refreshToken),
        models: p.models,
      };
    });
  }

  /** Model catalog for one provider; agy and OpenRouter are asked live, the rest are pinned. */
  async listModels(providerId: string): Promise<ModelInfo[]> {
    const id = canonicalProviderId(providerId);
    if (id === "antigravity") {
      const cred = this.#auth.peek(id);
      if (cred?.kind !== "cli") return [];
      return (await listAgyModels(cred.command)).map((x) => m(x.id, x.name, contextWindowFor(x.id)));
    }
    if (id === "openrouter") {
      const res = await (this.#fetch ?? fetch)(`${this.#baseUrls.openrouter ?? OPENROUTER_BASE_URL}/models`).catch(() => null);
      if (!res?.ok) return [];
      const body = (await res.json()) as { data?: Array<{ id: string; name?: string; context_length?: number }> };
      return (body.data ?? []).map((x) => m(x.id, x.name ?? x.id, x.context_length ?? DEFAULT_CONTEXT_WINDOW));
    }
    return PROVIDERS.find((p) => p.id === id)?.models ?? [];
  }

  #credentials(provider: string): CredentialSource {
    return { get: () => this.#auth.resolve(provider), refresh: () => this.#auth.refresh(provider) };
  }

  #antigravityClient(): AntigravityClient {
    const cred = this.#auth.peek("antigravity");
    if (cred?.kind !== "cli") throw new Error("Antigravity CLI (agy) is not installed");
    if (this.#agy?.command !== cred.command) {
      void this.#agy?.client.close();
      this.#agy = { command: cred.command, client: new AntigravityClient({ id: "antigravity", command: cred.command, profileHome: this.#auth.profileHome }) };
    }
    return this.#agy.client;
  }

  client(providerId: string, options?: { baseUrl?: string; apiKey?: string }): ProviderClient {
    const id = canonicalProviderId(providerId);
    const baseUrl = options?.baseUrl ?? this.#baseUrls[id];
    const shared = { fetch: this.#fetch, baseUrl };
    switch (id) {
      case "claude-subscription":
        if (!baseUrl) return this.claude;
        return new AnthropicClient({ id, ...shared, credentials: this.#credentials(id) });
      case "anthropic":
        return new AnthropicClient({ id, ...shared, credentials: this.#credentials(id) });
      case "openai":
        return new OpenAIResponsesClient({ id, ...shared, credentials: this.#credentials(id) });
      case "openai-codex":
        return new OpenAIResponsesClient({ id, ...shared, codex: true, credentials: this.#credentials(id) });
      case "openrouter":
        return new OpenAIChatClient({
          id,
          ...shared,
          baseUrl: baseUrl ?? OPENROUTER_BASE_URL,
          credentials: this.#credentials(id),
          headers: { "HTTP-Referer": "https://portal.nakode.moe", "X-Title": "Nako" },
        });
      case "fireworks":
        return new OpenAIChatClient({ id, ...shared, baseUrl: baseUrl ?? FIREWORKS_BASE_URL, credentials: this.#credentials(id) });
      case "gemini":
        return new GeminiClient({ id, ...shared, credentials: this.#credentials(id) });
      case "antigravity":
        return this.#antigravityClient();
      default: {
        // Any other id is an OpenAI-compatible endpoint; it needs a base URL.
        if (!baseUrl) throw new Error(`Unknown provider "${providerId}" and no base_url to treat it as OpenAI-compatible`);
        const key = options?.apiKey ?? this.#auth.env(`${id.toUpperCase().replaceAll("-", "_")}_API_KEY`) ?? this.#auth.env("OPENAI_API_KEY") ?? "";
        const fixed: Credential = { kind: "api-key", apiKey: key, source: "config" };
        return new OpenAIChatClient({ id, ...shared, credentials: { get: () => Promise.resolve(fixed) } });
      }
    }
  }

  /** First configured provider in catalog order (what `provider: auto` picks). */
  autoProvider(): string | null {
    return PROVIDERS.find((p) => this.#auth.peek(p.id) !== null)?.id ?? null;
  }

  /** Primary route from `model:` then the `fallback_model:` route, skipping any that can't be built. */
  routes(): ModelRoute[] {
    const out: ModelRoute[] = [];
    const primary = this.#config.model;
    const fallback = this.#config.fallback_model;
    const candidates = [
      { provider: primary?.provider, model: primary?.default, baseUrl: httpBaseUrl(primary?.base_url), apiKey: primary?.api_key },
      { provider: fallback?.provider, model: fallback?.model, baseUrl: httpBaseUrl(fallback?.base_url), apiKey: undefined },
    ];
    for (const c of candidates) {
      if (!c.model) continue;
      const requested = !c.provider || c.provider === "auto" ? this.autoProvider() : c.provider;
      if (!requested) continue;
      const provider = canonicalProviderId(requested);
      try {
        out.push({ provider, model: c.model, client: this.client(provider, { baseUrl: c.baseUrl, apiKey: c.apiKey }) });
      } catch {
        // Unconfigured route: the next one in the chain still serves.
      }
    }
    return out;
  }

  async close(): Promise<void> {
    const agy = this.#agy;
    this.#agy = undefined;
    await agy?.client.close();
  }
}

export type RoutedEvent = { route: ModelRoute; event: StreamEvent };

/** Waits before each retry of a route whose connection failed. */
const CONNECTION_RETRY_MS = [1_000, 3_000];

/**
 * Streams from the first route that answers. A connection failure before any event arrives is
 * retried on the same route a few times; it and any other retryable failure (429, 5xx) then move
 * to the next route. Once output has started, errors propagate.
 */
export async function* streamWithFallback(
  routes: ModelRoute[],
  req: Omit<CompletionRequest, "model">,
  onFallback?: (from: ModelRoute, error: unknown) => void | Promise<void>,
  presetInstructions?: string,
): AsyncGenerator<RoutedEvent> {
  if (routes.length === 0) throw new Error("No model routes configured");
  let lastError: unknown;
  for (const [i, route] of routes.entries()) {
    for (let attempt = 0; ; attempt++) {
      let started = false;
      try {
        for await (const event of route.client.stream({ ...req, model: route.model, ...(i === 0 && presetInstructions ? { systemPrompt: [req.systemPrompt, presetInstructions].filter(Boolean).join("\n\n") } : {}) })) {
          started = true;
          yield { route, event };
        }
        return;
      } catch (error) {
        lastError = error;
        if (started || req.signal?.aborted || !isRetryableProviderError(error)) throw error;
        // A dropped connection usually clears in a moment, so the same route gets another try first.
        if (error instanceof TypeError && attempt < CONNECTION_RETRY_MS.length) {
          await Bun.sleep(CONNECTION_RETRY_MS[attempt]!);
          continue;
        }
        if (i === routes.length - 1) throw error;
        await onFallback?.(route, error);
        break;
      }
    }
  }
  throw lastError;
}
