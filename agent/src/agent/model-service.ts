/** Model catalog, preset resolution, per-profile/per-session model options, and model-switch handoff tracking. */
import { slackSettings } from "../config/index.ts";
import { canonicalProviderId, type ModelRoute, PROVIDERS } from "../providers/registry.ts";
import type { NakoRuntime, TurnRequest } from "../runtime.ts";
import {
  type AgentFacadeOptions,
  type ContextAccess,
  ModelBodySchema,
  type PresetEntry,
  PresetsSchema,
  type ProfileContext,
  SwitchSchema,
} from "./profile-context.ts";

const EFFORT_PROVIDERS = new Set(["anthropic", "claude-subscription", "openai", "openai-codex"]);
const MODELS_TTL_MS = 60_000;

export function optionsFor(provider: string, model: string): { efforts: string[]; speeds: string[] } {
  return {
    efforts: EFFORT_PROVIDERS.has(canonicalProviderId(provider)) ? ["low", "medium", "high"] : [],
    speeds: canonicalProviderId(provider) !== "openai-codex" ? []
      : /^gpt-6\.2-(sol|astra)$/.test(model) ? ["normal", "fast", "ultrafast"]
      : model === "gpt-6.3-astra" ? ["normal", "fast"]
      : [],
  };
}

export class ModelService {
  readonly #runtime: NakoRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #access: ContextAccess;

  constructor(runtime: NakoRuntime, options: AgentFacadeOptions, access: ContextAccess) {
    this.#runtime = runtime;
    this.#options = options;
    this.#access = access;
  }

  resolveRoutes(ctx: ProfileContext, overrideProvider?: string | null, overrideModel?: string | null): ModelRoute[] {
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

  defaultModelOf(ctx: ProfileContext): { provider: string; model: string } {
    const route = this.resolveRoutes(ctx)[0];
    if (route) return { provider: route.provider, model: route.model };
    const provider = canonicalProviderId(ctx.config.model?.provider || ctx.registry.autoProvider() || "anthropic");
    return { provider, model: ctx.config.model?.default || "" };
  }

  /** The model a chat runs on now, for spotting a switch. */
  chatModel(ctx: ProfileContext, session: { provider: string | null; model: string | null }) {
    const def = this.defaultModelOf(ctx);
    return { provider: session.provider ?? def.provider, model: session.model ?? def.model };
  }

  /** The turn's model: the request's, else the chat's, else the one `slack.channel_models` pins for its channel. */
  turnModel(request: Pick<TurnRequest, "provider" | "model"> & { session: Pick<TurnRequest["session"], "source" | "chat_id" | "provider" | "model"> }, ctx: ProfileContext) {
    const { session } = request;
    const pinned = session.source === "slack" && !session.model && !session.provider
      ? slackSettings(ctx.config).channelModels[(session.chat_id ?? "").split(":")[0]!]
      : undefined;
    return {
      provider: request.provider ?? session.provider ?? pinned?.provider,
      model: request.model ?? session.model ?? pinned?.model,
      effort: pinned?.effort,
      speed: pinned?.speed,
    };
  }

  async resolveEffort(request: Pick<TurnRequest, "session" | "reasoningEffort">, ctx: ProfileContext, channelEffort?: string): Promise<string | undefined> {
    if (request.reasoningEffort) return request.reasoningEffort;
    const saved = await this.#runtime.store.getKv(`session_effort:${request.session.id}`);
    if (saved) return saved;
    if (channelEffort) return channelEffort;
    const configured = ctx.config.model?.reasoning_effort;
    return typeof configured === "string" && configured ? configured : undefined;
  }

  profileSpeed(ctx: ProfileContext): string {
    const tier = ctx.config.model?.service_tier;
    return tier === "priority" ? "fast" : typeof tier === "string" ? tier : "";
  }

  async sessionSpeed(ctx: ProfileContext, sessionId: string, channelSpeed?: string) {
    return await this.#runtime.store.getKv(`session_speed:${sessionId}`) || channelSpeed || this.profileSpeed(ctx);
  }

  async sessionTier(ctx: ProfileContext, sessionId: string, route: ModelRoute, channelSpeed?: string) {
    const speed = await this.sessionSpeed(ctx, sessionId, channelSpeed);
    if (!optionsFor(route.provider, route.model).speeds.includes(speed) || speed === "normal") return undefined;
    return speed === "fast" ? "priority" : speed;
  }

  async presets(profile: string): Promise<PresetEntry[]> {
    if (this.#options.portalApiCall) {
      return PresetsSchema.parse(await this.#options.portalApiCall("GET", `/profiles/${encodeURIComponent(profile)}/presets`));
    }
    return PresetsSchema.parse((await this.#runtime.portalState.modelPicks(profile)).presets);
  }

  async presetSelection(profile: string, body: unknown) {
    const parsed = ModelBodySchema.parse(body ?? {});
    if (!parsed.presetId) return parsed;
    const preset = (await this.presets(profile)).find(p => p.id === parsed.presetId);
    if (!preset) throw new Error("No preset with that ID");
    return ModelBodySchema.parse({ ...preset.pick, presetId: preset.id });
  }

  async presetId(profile: string, sessionId: string, overridden: boolean) {
    return await this.#runtime.store.getKv(`session_preset:${sessionId}`) || (!overridden && await this.#runtime.store.getKv(`profile_preset:${profile}`)) || undefined;
  }

  instructionsFor(preset: PresetEntry | undefined, route: ModelRoute) {
    return preset && canonicalProviderId(preset.pick.provider) === route.provider && preset.pick.model === route.model ? preset.instructions : undefined;
  }

  async turnPreset(request: TurnRequest, ctx: ProfileContext, isGuest: boolean) {
    const pick = this.turnModel(request, ctx);
    if (isGuest) return { pick };
    if (request.preset) {
      const presets = await this.presets(request.profile);
      const matches = presets.filter(p => p.id === request.preset || p.name.toLowerCase() === request.preset!.toLowerCase());
      if (matches.length !== 1) throw new Error(`Unknown or ambiguous preset: ${request.preset}`);
      const preset = matches[0]!;
      return { pick: preset.pick, preset };
    }
    const id = await this.presetId(request.profile, request.session.id, Boolean(pick.model || pick.provider));
    return { pick, preset: id ? (await this.presets(request.profile)).find(p => p.id === id) : undefined };
  }

  async models(profile: string): Promise<Array<{ provider: string; label: string; models: string[] }>> {
    const ctx = await this.#access.getContext(profile);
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

  async model(profile: string): Promise<unknown> {
    const ctx = await this.#access.getContext(profile);
    const cur = this.defaultModelOf(ctx);
    const effort = typeof ctx.config.model?.reasoning_effort === "string" ? ctx.config.model.reasoning_effort : "";
    return {
      ...cur,
      presetId: await this.#runtime.store.getKv(`profile_preset:${profile}`) || undefined,
      ...(effort ? { effort } : {}),
      speed: this.profileSpeed(ctx),
      ...optionsFor(cur.provider, cur.model),
      cacheRates6h: await this.#runtime.store.portalCacheRates(profile),
    };
  }

  modelOptions(_profile: string, provider: string, model: string): Promise<unknown> {
    return Promise.resolve(optionsFor(provider, model));
  }

  async setModelOptions(profile: string, body: unknown): Promise<void> {
    const parsed = await this.presetSelection(profile, body);
    const ctx = await this.#access.getContext(profile);
    const cur = this.defaultModelOf(ctx);
    const provider = canonicalProviderId(parsed.provider ?? cur.provider);
    const model = parsed.model ?? cur.model;
    if (!provider || !model) throw new Error("Pick a provider and model");
    await this.#runtime.config.update(profile, (draft) => {
      const next = { ...draft.model, provider, default: model };
      if (parsed.effort !== undefined) {
        if (parsed.effort) next.reasoning_effort = parsed.effort;
        else delete next.reasoning_effort;
      }
      if (parsed.speed !== undefined) {
        if (parsed.speed) next.service_tier = parsed.speed === "fast" ? "priority" : parsed.speed;
        else delete next.service_tier;
      }
      draft.model = next;
    });
    await this.#runtime.store.setKv(`profile_preset:${profile}`, parsed.presetId ?? "");
    await this.#access.reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async sessionModel(profile: string, sessionId: string) {
    const ctx = await this.#access.getContext(profile);
    const raw = await this.#runtime.store.getSession(sessionId);
    const session = raw ? await this.#runtime.store.liveSession(raw) : null;
    if (!session || (session.profile_name ?? "default") !== profile) throw new Error("No chat with that id");
    const id = session.id;
    const def = this.defaultModelOf(ctx);
    const provider = session.provider ? canonicalProviderId(session.provider) : def.provider;
    const model = session.model ?? def.model;
    const savedEffort = await this.#runtime.store.getKv(`session_effort:${id}`);
    const defaultEffort = typeof ctx.config.model?.reasoning_effort === "string" ? ctx.config.model.reasoning_effort : "";
    const effort = savedEffort || defaultEffort;
    return {
      provider,
      model,
      ...(effort ? { effort } : {}),
      cacheRates6h: await this.#runtime.store.portalCacheRates(profile),
      presetId: await this.presetId(profile, id, Boolean(session.model || session.provider)),
      overridden: Boolean(session.model || session.provider || savedEffort),
      speed: await this.sessionSpeed(ctx, id),
      ...optionsFor(provider, model),
    };
  }

  /** Keeps `model` when `provider` offers it, otherwise that provider's first model. */
  async #modelOffered(profile: string, provider: string, model: string): Promise<string> {
    const offered = (await this.models(profile)).find((row) => row.provider === provider)?.models ?? [];
    return offered.length === 0 || offered.includes(model) ? model : offered[0]!;
  }

  async setSessionModel(profile: string, sessionId: string, body: unknown): Promise<unknown> {
    const parsed = await this.presetSelection(profile, body);
    const raw = await this.#runtime.store.getSession(sessionId);
    const session = raw ? await this.#runtime.store.liveSession(raw) : null;
    if (!session || (session.profile_name ?? "default") !== profile) throw new Error("No chat with that id");
    const id = session.id;
    const ctx = await this.#access.getContext(profile);
    const def = this.defaultModelOf(ctx);
    const before = this.chatModel(ctx, session);
    if (parsed.reset) {
      await this.#runtime.store.setSessionModel(id, null, null);
      await this.#runtime.store.setKv(`session_effort:${id}`, "");
      await this.#runtime.store.setKv(`session_speed:${id}`, "");
    } else {
      const provider = parsed.provider ? canonicalProviderId(parsed.provider) : (session.provider ?? def.provider);
      const kept = session.model ?? def.model;
      const model = parsed.model ?? (parsed.provider ? await this.#modelOffered(profile, provider, kept) : kept);
      if (!model) throw new Error("Pick a model");
      await this.#runtime.store.setSessionModel(id, model, provider);
      if (parsed.speed !== undefined) await this.#runtime.store.setKv(`session_speed:${id}`, parsed.speed);
      if (parsed.effort !== undefined) {
        await this.#runtime.store.setKv(`session_effort:${id}`, parsed.effort);
      }
    }
    await this.#runtime.store.setKv(`session_preset:${id}`, parsed.presetId ?? "");
    await this.#noteSwitch(ctx, id, before);
    return this.sessionModel(profile, id);
  }

  /**
   * A chat with history that moves to another model hands off on its next turn, so the new model starts
   * from a note instead of a transcript it may not fit or read the same way. Switching back undoes it.
   */
  async #noteSwitch(ctx: ProfileContext, sessionId: string, before: { provider: string; model: string }): Promise<void> {
    const session = await this.#runtime.store.getSession(sessionId);
    if (!session || session.message_count === 0) return;
    const key = `handoff_from:${sessionId}`;
    const left = SwitchSchema.safeParse(JSON.parse(await this.#runtime.store.getKv(key) || "null"));
    const from = left.success ? left.data : before;
    const after = this.chatModel(ctx, session);
    if (canonicalProviderId(after.provider) === canonicalProviderId(from.provider) && after.model === from.model) await this.#runtime.store.deleteKv(key);
    else await this.#runtime.store.setKv(key, JSON.stringify(from));
  }
}
