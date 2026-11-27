import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { type AppConfig, type McpServerConfig, loadProfileConfig, loadProfileEnv } from "../config/index.ts";
import { McpManager, type McpServerStatus } from "../mcp/manager.ts";
import { MemoryStore } from "../memory/store.ts";
import { AuthLoader } from "../providers/auth.ts";
import type { FetchLike } from "../providers/http.ts";
import { canonicalProviderId, type ModelRoute, PROVIDERS, ProviderRegistry } from "../providers/registry.ts";
import type { ToolCall } from "../providers/types.ts";
import type { AgentRuntimeFacade, CommandInfo, NakoRuntime, TurnCallbacks, TurnOutput, TurnRequest } from "../runtime.ts";
import { SkillsStore } from "../skills/store.ts";
import { type BuiltinTools, createBuiltinTools } from "../tools/index.ts";
import { compactIfNeeded, splitHistory } from "./compaction.ts";
import { runAgentTurn } from "./loop.ts";
import { buildSystemPrompt } from "./prompt.ts";

const BUILTIN_COMMANDS: CommandInfo[] = [
  { name: "stop", description: "Stop the running turn", skill: false },
  { name: "compact", description: "Summarize older turns to free context space", skill: false },
  { name: "status", description: "Show profile, active model, and connected MCP servers", skill: false },
  { name: "model", description: "Switch this chat's model (/model provider/model or /model reset)", skill: false },
];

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

const EFFORT_PROVIDERS = new Set(["anthropic", "claude-subscription", "openai", "openai-codex"]);
const MODELS_TTL_MS = 60_000;

const ModelBodySchema = z.looseObject({
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  reset: z.boolean().optional(),
});

const SecretResolveSchema = z.looseObject({
  value: z.string().optional(),
  cancelled: z.boolean().optional(),
});

type ProfileContext = {
  profile: string;
  profileHome: string;
  config: AppConfig;
  env: Record<string, string | undefined>;
  auth: AuthLoader;
  registry: ProviderRegistry;
  memory: MemoryStore;
  skills: SkillsStore;
  tools: BuiltinTools;
  mcp: McpManager;
  modelsCache: { at: number; rows: Array<{ provider: string; label: string; models: string[] }> } | null;
};

export type AgentFacadeOptions = {
  connectMcp?: boolean;
  fetch?: FetchLike;
  baseUrls?: Partial<Record<string, string>>;
  agyCommand?: string | null;
};

function optionsFor(provider: string): { efforts: string[]; speeds: string[] } {
  return {
    efforts: EFFORT_PROVIDERS.has(canonicalProviderId(provider)) ? ["low", "medium", "high"] : [],
    speeds: [],
  };
}

function toolSummary(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "url", "query", "pattern", "name", "code"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim().split("\n")[0]!.slice(0, 80);
  }
  const first = Object.values(args).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return (first ?? "").trim().split("\n")[0]!.slice(0, 80);
}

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

function updateConfigModel(profileHome: string, provider: string, model: string): void {
  const cfgPath = join(profileHome, "config.yaml");
  const doc = existsSync(cfgPath) ? YAML.parseDocument(readFileSync(cfgPath, "utf8")) : new YAML.Document({});
  doc.setIn(["model", "provider"], provider);
  doc.setIn(["model", "default"], model);
  const tmp = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, doc.toString(), "utf8");
  renameSync(tmp, cfgPath);
}

function mapMcpStatus(state: string): "connected" | "connecting" | "failed" | "disabled" | "lazy" | "configured" | "installing" {
  switch (state) {
    case "connected":
      return "connected";
    case "connecting":
      return "connecting";
    case "disabled":
      return "disabled";
    case "error":
    case "needs_auth":
      return "failed";
    default:
      return "configured";
  }
}

function mcpAuthKind(rawCfg: McpServerConfig | undefined): "none" | "header" | "oauth" {
  if (rawCfg?.auth === "oauth" || (rawCfg?.auth && typeof rawCfg.auth === "object")) return "oauth";
  if (rawCfg?.headers && Object.keys(rawCfg.headers).length > 0) return "header";
  return "none";
}

function formatMcpServer(
  item: ReturnType<McpManager["list"]>[number],
  st: McpServerStatus | undefined,
  rawCfg: McpServerConfig | undefined,
  profileHome: string,
) {
  const auth = mcpAuthKind(rawCfg);
  const state = st?.state ?? (item.enabled ? "stopped" : "disabled");
  const hasOauthToken = auth === "oauth" && existsSync(join(profileHome, "mcp-tokens", `${item.name}.json`));
  return {
    name: item.name,
    url: item.url ?? "",
    command: item.command ?? "",
    args: item.args ?? [],
    env: Object.keys(rawCfg?.env ?? {}),
    auth,
    enabled: item.enabled,
    plugin: "",
    status: mapMcpStatus(state),
    error: st?.error ?? "",
    signed_in: auth !== "oauth" || st?.state === "connected" || hasOauthToken,
    picked: Boolean(rawCfg?.tools?.length || rawCfg?.disabled_tools?.length),
    codex: "",
    installing: false,
  };
}

class WiredAgentFacade implements AgentRuntimeFacade {
  readonly #runtime: NakoRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #contexts = new Map<string, ProfileContext>();
  readonly #activeAsks = new Map<string, TurnCallbacks["ask"]>();

  constructor(runtime: NakoRuntime, options: AgentFacadeOptions = {}) {
    this.#runtime = runtime;
    this.#options = options;
  }

  #getContext(profile: string): ProfileContext {
    let ctx = this.#contexts.get(profile);
    if (ctx) return ctx;

    const profileHome = this.#runtime.profileHome(profile);
    const config = loadProfileConfig(profileHome);
    const env: Record<string, string | undefined> = { ...process.env, ...loadProfileEnv(profileHome) };
    const auth = new AuthLoader({
      profileHome,
      env,
      fetch: this.#options.fetch,
      agyCommand: this.#options.agyCommand,
    });
    const registry = new ProviderRegistry({
      auth,
      config,
      fetch: this.#options.fetch,
      baseUrls: this.#options.baseUrls,
    });
    const memory = new MemoryStore(profileHome, {
      memory: config.memory?.memory_char_limit,
      user: config.memory?.user_char_limit,
    });
    const skills = new SkillsStore(profileHome);
    const vault = this.#runtime.vault(profile);

    const tools = createBuiltinTools({
      profileHome,
      config,
      env,
      memory,
      skills,
      sessions: this.#runtime.store,
      vault,
      onSecretRequest: async (req) => {
        const ask = this.#activeAsks.get(req.sessionId);
        if (!ask) throw new Error("No portal client is attached to this turn");
        const already = vault.about(req.name) !== null;
        const raw = await ask({
          method: "secret",
          params: { name: req.name, note: req.note, replace: already },
          private: { name: req.name },
        });
        const parsed = SecretResolveSchema.safeParse(raw);
        const value = parsed.success ? parsed.data.value : typeof raw === "string" ? raw : undefined;
        if (value) {
          vault.put(req.name, value, { note: req.note || undefined, origin: "you" });
          this.#runtime.emit("secrets_changed");
        }
      },
    });

    const mcp = new McpManager({
      registry: tools.registry,
      profileHome,
      servers: config.mcp_servers,
      env,
      fetch: this.#options.fetch,
    });

    ctx = { profile, profileHome, config, env, auth, registry, memory, skills, tools, mcp, modelsCache: null };
    this.#contexts.set(profile, ctx);

    if ((this.#options.connectMcp ?? true) && Object.keys(config.mcp_servers ?? {}).length > 0) {
      void mcp
        .startAll()
        .then(() => this.#runtime.emit("mcp_changed"))
        .catch(() => undefined);
    }

    return ctx;
  }

  async #reloadProfile(profile: string): Promise<void> {
    const existing = this.#contexts.get(profile);
    if (!existing) return;
    this.#contexts.delete(profile);
    existing.tools.shutdown();
    await existing.mcp.shutdown().catch(() => undefined);
  }

  #resolveRoutes(ctx: ProfileContext, overrideProvider?: string | null, overrideModel?: string | null): ModelRoute[] {
    const base = ctx.registry.routes();
    const out: ModelRoute[] = [];
    if (overrideModel) {
      const requested = overrideProvider || ctx.config.model?.provider || ctx.registry.autoProvider();
      if (requested) {
        const canonical = canonicalProviderId(requested === "auto" ? (ctx.registry.autoProvider() ?? requested) : requested);
        try {
          out.push({ provider: canonical, model: overrideModel, client: ctx.registry.client(canonical) });
        } catch {
          // Fall back to profile routes below if override provider is unavailable.
        }
      }
    }
    for (const route of base) {
      if (!out.some((r) => r.provider === route.provider && r.model === route.model)) out.push(route);
    }
    if (out.length === 0) {
      const auto = ctx.registry.autoProvider();
      const firstModel = auto ? PROVIDERS.find((p) => p.id === auto)?.models[0]?.id : undefined;
      if (auto && firstModel) out.push({ provider: auto, model: firstModel, client: ctx.registry.client(auto) });
    }
    return out;
  }

  #defaultModelOf(ctx: ProfileContext): { provider: string; model: string } {
    const route = this.#resolveRoutes(ctx)[0];
    if (route) return { provider: route.provider, model: route.model };
    const provider = canonicalProviderId(ctx.config.model?.provider || ctx.registry.autoProvider() || "anthropic");
    return { provider, model: ctx.config.model?.default || "" };
  }

  async #handleSlashCommand(request: TurnRequest, ctx: ProfileContext): Promise<TurnOutput | null> {
    const trimmed = request.text.trim();
    if (!trimmed.startsWith("/")) return null;
    const [cmd, ...rest] = trimmed.split(/\s+/);
    const arg = rest.join(" ").trim();

    if (cmd === "/status") {
      const active = this.#resolveRoutes(ctx, request.session.provider, request.session.model)[0];
      const mcpCount = ctx.mcp.status().filter((s) => s.state === "connected").length;
      return {
        text: [
          `profile: ${request.profile}`,
          `model: ${active ? `${active.model} via ${active.provider}` : "none configured"}`,
          `messages: ${request.history.length}`,
          `mcp connected: ${mcpCount}/${ctx.mcp.status().length}`,
        ].join("\n"),
        outcome: "success",
      };
    }

    if (cmd === "/compact") {
      const routes = this.#resolveRoutes(ctx, request.session.provider, request.session.model);
      if (routes.length === 0) return { text: "no model configured to summarize history.", outcome: "failure" };
      const rows = await this.#runtime.store.getMessages(request.session.id, { activeOnly: true });
      if (splitHistory(rows).conversation.length < 4) {
        return { text: "conversation is already short; nothing to compact.", outcome: "success" };
      }
      const summary = await compactIfNeeded({
        store: this.#runtime.store,
        sessionId: request.session.id,
        routes,
        systemPrompt: request.systemPrompt,
        contextWindow: 100,
        thresholdRatio: 0.1,
        keepRatio: 0.25,
        signal: request.signal,
      });
      return { text: summary ? "compacted older turns into a summary." : "nothing needed compaction.", outcome: "success" };
    }

    if (cmd === "/model") {
      if (!arg) {
        const cur = this.#resolveRoutes(ctx, request.session.provider, request.session.model)[0];
        return { text: cur ? `current model: ${cur.provider}/${cur.model}` : "no model configured.", outcome: "success" };
      }
      if (arg === "reset") {
        await this.#runtime.store.setSessionModel(request.session.id, null, null);
        return { text: "reset this chat to the profile default model.", outcome: "success" };
      }
      const slash = arg.indexOf("/");
      const provider = slash > 0 ? canonicalProviderId(arg.slice(0, slash)) : (this.#resolveRoutes(ctx)[0]?.provider ?? null);
      const model = slash > 0 ? arg.slice(slash + 1) : arg;
      await this.#runtime.store.setSessionModel(request.session.id, model, provider);
      return { text: `switched this chat to ${provider ? `${provider}/` : ""}${model}.`, outcome: "success" };
    }

    return null;
  }

  async runTurn(request: TurnRequest, callbacks: TurnCallbacks): Promise<TurnOutput> {
    const ctx = this.#getContext(request.profile);
    const slash = await this.#handleSlashCommand(request, ctx);
    if (slash) return slash;

    const routes = this.#resolveRoutes(ctx, request.session.provider, request.session.model);
    if (routes.length === 0) {
      return {
        text: "no model provider is configured for this profile yet. check .env, auth.json, or claude-logins.",
        outcome: "failure",
      };
    }

    const cwd = request.session.cwd || ctx.config.terminal?.cwd || process.cwd();
    const extra =
      request.session.source === "portal"
        ? "You are chatting in the user's private Nako Portal app. End every reply with <signoff>...</signoff> on its own line: a 3-9 word lowercase aside about the specific thing you just did."
        : undefined;
    const systemPrompt = buildSystemPrompt({
      profileHome: request.profileHome,
      profileName: request.profile,
      cwd,
      memory: ctx.memory,
      skills: ctx.skills,
      memoryEnabled: ctx.config.memory?.memory_enabled,
      userProfileEnabled: ctx.config.memory?.user_profile_enabled,
      model: routes[0]?.model,
      provider: routes[0]?.provider,
      session: {
        source: request.session.source,
        chatName: request.session.title ?? undefined,
        userName: request.session.display_name ?? undefined,
        sessionId: request.session.id,
      },
      extra,
    });

    let roundText = "";
    this.#activeAsks.set(request.session.id, callbacks.ask);
    try {
      const result = await runAgentTurn({
        store: this.#runtime.store,
        sessionId: request.session.id,
        routes,
        systemPrompt,
        tools: ctx.tools.registry.specs(),
        executor: {
          execute: (call: ToolCall, toolCtx) => ctx.tools.registry.call(call.name, call.arguments, toolCtx),
        },
        toolContext: { profileName: request.profile, profileHome: request.profileHome, cwd },
        steering: request.steering,
        signal: request.signal,
        maxTurns: ctx.config.agent?.max_turns ?? 60,
        callbacks: {
          onTextDelta: (delta) => {
            roundText += delta;
            callbacks.text(roundText);
          },
          onToolStart: (call) => {
            roundText = "";
            callbacks.tool({ callId: call.id, name: call.name, context: toolSummary(call.arguments), state: "running" });
          },
          onToolEnd: (call, outcome) => {
            callbacks.tool({
              callId: call.id,
              name: call.name,
              context: toolSummary(call.arguments),
              state: outcome.isError ? "failed" : "done",
            });
          },
        },
      });

      const outcome = result.status === "completed" ? "success" : result.status === "interrupted" ? "cancelled" : "failure";
      if (result.status === "error" && !result.text) {
        return { text: `The turn failed: ${result.error ?? "unknown error"}`, outcome: "failure", persisted: false };
      }
      return { text: result.text, outcome, persisted: true };
    } finally {
      this.#activeAsks.delete(request.session.id);
    }
  }

  providers(profile: string): Promise<unknown[]> {
    const ctx = this.#getContext(profile);
    return Promise.resolve(
      ctx.registry.status().map((s) => {
        const meta = PROVIDER_META[s.id];
        return {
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
        };
      }),
    );
  }

  async setProviderKey(profile: string, slug: string, value: string): Promise<void> {
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.kind !== "key" || !meta.envVar) {
      throw new Error(`Provider "${slug}" does not take an API key`);
    }
    if (!value.trim()) throw new Error("API key cannot be empty");
    updateDotEnv(join(this.#runtime.profileHome(profile), ".env"), meta.envVar, value.trim());
    await this.#reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async removeProviderKey(profile: string, slug: string): Promise<void> {
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.envVars.length === 0) {
      throw new Error(`Provider "${slug}" does not store an API key`);
    }
    const envPath = join(this.#runtime.profileHome(profile), ".env");
    for (const envVar of meta.envVars) updateDotEnv(envPath, envVar, null);
    await this.#reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async models(profile: string): Promise<Array<{ provider: string; label: string; models: string[] }>> {
    const ctx = this.#getContext(profile);
    if (ctx.modelsCache && Date.now() - ctx.modelsCache.at < MODELS_TTL_MS) {
      return ctx.modelsCache.rows;
    }
    const configured = ctx.registry.status().filter((p) => p.configured);
    const rows = await Promise.all(
      configured.map(async (p) => {
        let models = p.models.map((m) => m.id);
        if (models.length === 0) {
          try {
            const fetched = await Promise.race([ctx.registry.listModels(p.id), Bun.sleep(4000).then(() => [])]);
            models = fetched.map((m) => m.id).slice(0, 60);
          } catch {
            models = [];
          }
        }
        return { provider: p.id, label: p.label, models };
      }),
    );
    const nonEmpty = rows.filter((r) => r.models.length > 0);
    ctx.modelsCache = { at: Date.now(), rows: nonEmpty };
    return nonEmpty;
  }

  model(profile: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const cur = this.#defaultModelOf(ctx);
    return Promise.resolve({ ...cur, ...optionsFor(cur.provider) });
  }

  modelOptions(_profile: string, provider: string, _model: string): Promise<unknown> {
    return Promise.resolve(optionsFor(provider));
  }

  async setModelOptions(profile: string, body: unknown): Promise<void> {
    const parsed = ModelBodySchema.parse(body ?? {});
    const ctx = this.#getContext(profile);
    const cur = this.#defaultModelOf(ctx);
    const provider = canonicalProviderId(parsed.provider ?? cur.provider);
    const model = parsed.model ?? cur.model;
    if (!provider || !model) throw new Error("Pick a provider and model");
    updateConfigModel(ctx.profileHome, provider, model);
    await this.#reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async sessionModel(profile: string, sessionId: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const session = await this.#runtime.store.getSession(sessionId);
    if (!session) throw new Error("No chat with that id");
    const def = this.#defaultModelOf(ctx);
    const provider = session.provider ? canonicalProviderId(session.provider) : def.provider;
    const model = session.model ?? def.model;
    return {
      provider,
      model,
      overridden: Boolean(session.model || session.provider),
      ...optionsFor(provider),
    };
  }

  async setSessionModel(profile: string, sessionId: string, body: unknown): Promise<unknown> {
    const parsed = ModelBodySchema.parse(body ?? {});
    const session = await this.#runtime.store.getSession(sessionId);
    if (!session) throw new Error("No chat with that id");
    const ctx = this.#getContext(profile);
    const def = this.#defaultModelOf(ctx);
    if (parsed.reset) {
      await this.#runtime.store.setSessionModel(sessionId, null, null);
    } else {
      const provider = parsed.provider ? canonicalProviderId(parsed.provider) : (session.provider ?? def.provider);
      const model = parsed.model ?? session.model ?? def.model;
      if (!model) throw new Error("Pick a model");
      await this.#runtime.store.setSessionModel(sessionId, model, provider);
    }
    const providers = await this.models(profile);
    const updated = (await this.#runtime.store.getSession(sessionId))!;
    const provider = updated.provider ? canonicalProviderId(updated.provider) : def.provider;
    const model = updated.model ?? def.model;
    return {
      provider,
      model,
      providers,
      overridden: Boolean(updated.model || updated.provider),
      ...optionsFor(provider),
    };
  }

  mcpServers(profile: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const statuses = new Map(ctx.mcp.status().map((s) => [s.name, s]));
    const servers = ctx.mcp
      .list()
      .map((item) => formatMcpServer(item, statuses.get(item.name), ctx.config.mcp_servers?.[item.name], ctx.profileHome));
    return Promise.resolve({ servers, codex: false });
  }

  async mcpSetEnabled(profile: string, name: string, enabled: boolean): Promise<void> {
    const ctx = this.#getContext(profile);
    if (enabled) await ctx.mcp.enable(name);
    else await ctx.mcp.disable(name);
    this.#runtime.emit("mcp_changed");
  }

  async mcpTest(profile: string, name: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const res = await ctx.mcp.test(name);
    return {
      ok: res.ok,
      error: res.error ?? "",
      tools: res.tools.map((toolName) => ({ name: toolName, description: "", on: true })),
    };
  }

  commands(profile: string): Promise<CommandInfo[]> {
    const ctx = this.#getContext(profile);
    const skillCommands: CommandInfo[] = ctx.skills.list().map((s) => ({
      name: s.name,
      description: s.description,
      skill: true,
    }));
    return Promise.resolve([...BUILTIN_COMMANDS, ...skillCommands]);
  }

  processes(profile: string, sessionId: string): Promise<unknown[]> {
    const ctx = this.#getContext(profile);
    return Promise.resolve(
      ctx.tools.terminal
        .list()
        .filter((p) => p.sessionId === sessionId)
        .map((p) => ({
          id: p.id,
          command: p.command,
          label: p.command.slice(0, 60),
          cwd: p.cwd,
          running: p.exitCode === null,
          ended: p.exitCode === null ? null : "exited",
          started_at: Math.floor(p.startedAt / 1000),
          exited_at: p.exitCode === null ? null : Math.floor(Date.now() / 1000),
          exit_code: p.exitCode,
          notify: false,
        })),
    );
  }

  processLog(profile: string, sessionId: string, procId: string, lines = 200): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const proc = ctx.tools.terminal.get(procId);
    if (!proc || proc.sessionId !== sessionId) return Promise.resolve(null);
    const redacted = ctx.tools.terminal.redact(proc.output);
    const tail = redacted.split("\n").slice(-Math.max(1, lines)).join("\n");
    return Promise.resolve({ lines: tail, total_chars: redacted.length });
  }

  async shutdown(): Promise<void> {
    for (const ctx of this.#contexts.values()) {
      ctx.tools.shutdown();
      await ctx.mcp.shutdown().catch(() => undefined);
    }
    this.#contexts.clear();
  }
}

export function createAgentFacade(runtime: NakoRuntime, options: AgentFacadeOptions = {}): AgentRuntimeFacade {
  return new WiredAgentFacade(runtime, options);
}
