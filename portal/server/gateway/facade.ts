/** Compose the headless application with the core. No UI connection is required. */
import { z } from "zod";
import { CoreAgent, type AgentFacadeOptions } from "../../../agent/src/agent/facade.ts";
import type { ModelService } from "../../../agent/src/agent/model-service.ts";
import { ModelBodySchema, type ProfileContext } from "../../../agent/src/agent/profile-context.ts";
import { slackSettings } from "../../../agent/src/config/index.ts";
import { PortalStateStore } from "../../../agent/src/db/portal-state.ts";
import { streamWithFallback } from "../../../agent/src/providers/registry.ts";
import type { AgentRuntimeFacade, NakoRuntime, SlackJudgeInput, SlackVerdict, TurnCallbacks, TurnOutput, TurnRequest } from "./runtime.ts";
import { createPortalToolsFactory, type PortalToolDeps } from "./tools.ts";
import { setSlackNames, slackNames } from "./transports/slack-names.ts";
import { type ModulePolicy, turnPolicy } from "./policy.ts";

const SLACK_JUDGE_TIMEOUT_MS = 20_000;
const SLACK_JUDGE_PROMPT = [
  "You are the judge who decides whether Nako, an AI assistant in a Slack workspace, should respond to or take action on a message.",
  "You see how the message reached Nako, the instructions Nako follows in this channel, the recent messages, and the new message. Answer RESPOND when the message asks Nako something, follows up on Nako's work or reply, needs an action Nako owns, or the channel instructions say Nako should speak up. Answer SKIP for acknowledgments, people talking to each other or about Nako without wanting anything from it, and anything Nako would only echo.",
  "When unsure, answer RESPOND: Nako can still stay silent after reading it.",
  "Reply with RESPOND or SKIP alone on the first line, then one short line giving the reason.",
].join("\n");

type JudgeKey = "slack_judge_preset" | "comment_judge_preset";

export type PortalOptions = Pick<AgentFacadeOptions, "connectMcp" | "fetch" | "baseUrls" | "agyCommand" | "onProcessExit" | "moduleTools" | "moduleMcp"> &
  Omit<PortalToolDeps, "access"> & { modules?: ModulePolicy };

const TOOLSETS = {
  browser_vault: "browser",
  preset_manage: "presets",
  browser_exec: "browser",
  desktop: "browser",
  computer_use: "computer_use",
  image_generate: "image_gen",
  cronjob_manage: "cronjob",
  access_manage: "access",
  send_message: "messaging",
  slack_message: "messaging",
  slack_file_download: "messaging",
  spawn_thread: "groups",
  group_list: "groups",
  group_overview: "groups",
  group_create: "groups",
  group_update: "groups",
  group_thread_update: "groups",
  group_delete: "groups",
  group_add: "groups",
  group_remove: "groups",
  user_location: "location",
  wake_owner: "messaging",
};

export function createAgentFacade(runtime: NakoRuntime, options: PortalOptions = {}): AgentRuntimeFacade {
  const { portalDir, portalApiCall, onSendMessage, slackHistory, runCronJob, modules, ...core } = options;
  const state = new PortalStateStore(runtime.database);
  const createTools = createPortalToolsFactory({ access: runtime.access, portalDir, portalApiCall, onSendMessage, slackHistory, runCronJob });
  return new PortalAgent(runtime, {
    ...core,
    createTools: (deps) => createTools({ ...deps, rootHome: runtime.rootHome }),
    toolsets: TOOLSETS,
    policy: (turn, config) => turnPolicy(runtime, turn, config, modules),
    autoApprove: async ({ session, profile }) => session.source === "portal" && await runtime.store.getKv(`yolo:portal:${profile}:${session.chat_id ?? session.id}`) === "1",
    channelModel: (session, config) => session.source === "slack" ? slackSettings(config).channelModels[(session.chat_id ?? "").split(":")[0]!] : undefined,
    presets: async profile => portalApiCall ? portalApiCall("GET", `/profiles/${encodeURIComponent(profile)}/presets`) : (await state.modelPicks(profile)).presets,
  });
}

class PortalAgent extends CoreAgent {
  protected override async getContext(profile: string, isolated = false) {
    return super.getContext(profile, isolated || await this.runtime.store.getKv(`portal:role:${profile}`) !== null);
  }

  override async runTurn(turn: TurnRequest, callbacks: TurnCallbacks): Promise<TurnOutput> {
    if (turn.session.source !== "portal" || turn.session.user_id !== "member") return super.runTurn(turn, callbacks);
    try {
      return await super.runTurn(turn, callbacks);
    } catch {
      return { text: "The chat could not complete this request.", outcome: "failure" };
    }
  }

  // Sidebar naming runs independently of turn policy. Use the first-message fallback for members.
  override async nameChat(profile: string, session: TurnRequest["session"], text: string) {
    if (session.user_id === "member" || await this.runtime.store.getKv(`portal:role:${profile}`) !== null) return null;
    return super.nameChat(profile, session, text);
  }

  // Slack free-response judge

  async judgeSlack(profile: string, input: SlackJudgeInput): Promise<SlackVerdict | null> {
    if (await this.runtime.store.getKv(`portal:role:${profile}`) !== null) return null;
    const ctx = await this.getContext(profile);
    const slack = slackSettings(ctx.config);
    const pick = await this.#judgePick(profile, ctx, input.sessionId, "slack_judge_preset", input.chatId);
    const names = await slackNames(this.runtime.store, profile);
    const routes = this.modelsService.resolveRoutes(ctx, pick.provider, pick.model);
    if (routes.length === 0) return null;
    const rules = [slack.append, slack.channelPrompts[input.channel]].filter(Boolean).join("\n\n");
    const prompt = [
      `[How it reached Nako]\n${input.tagged ? "It tagged Nako." : `It didn't tag Nako. It says one of Nako's names (${names.join(", ") || "none set"}), or it's in a channel Nako watches or a thread Nako is part of.`}`,
      `[Channel instructions Nako follows here]\n${rules || "(none)"}`,
      `[Recent messages, oldest first]\n${input.recent || "(none)"}`,
      `[New message]\n${input.message}`,
    ].join("\n\n");
    return this.#verdict(routes, pick.effort, input.sessionId, "slack", SLACK_JUDGE_PROMPT, prompt);
  }

  async judgeComment(profile: string, input: { sessionId: string; instructions: string; text: string }): Promise<SlackVerdict | null> {
    if (await this.runtime.store.getKv(`portal:role:${profile}`) !== null) return null;
    const ctx = await this.getContext(profile);
    const pick = await this.#judgePick(profile, ctx, input.sessionId, "comment_judge_preset");
    const routes = this.modelsService.resolveRoutes(ctx, pick.provider, pick.model);
    if (routes.length === 0) return null;
    return this.#verdict(routes, pick.effort, input.sessionId, "drive", input.instructions, input.text);
  }

  async #verdict(routes: ReturnType<ModelService["resolveRoutes"]>, effort: string | undefined, sessionId: string | null, source: string, systemPrompt: string, prompt: string): Promise<SlackVerdict | null> {
    let text = "";
    try {
      for await (const { route, event } of streamWithFallback(routes, {
        sessionId: sessionId ?? crypto.randomUUID(),
        source,
        systemPrompt,
        messages: [{ role: "user", content: prompt }],
        maxTokens: source === "slack" ? 2048 : 200,
        reasoningEffort: effort || undefined,
        signal: AbortSignal.timeout(SLACK_JUDGE_TIMEOUT_MS),
      })) {
        if (event.type === "text-delta") text += event.text;
        else if (event.type === "usage" && sessionId) await this.runtime.store.recordUsage({ sessionId, model: route.model, provider: route.provider, ...event.usage, cacheable: false });
      }
    } catch (error) {
      console.error(`${source} judge: couldn't decide`, error);
      return null;
    }
    const [first = "", ...rest] = text.trim().split("\n");
    const verdict = first.trim().toUpperCase();
    if (verdict !== "RESPOND" && verdict !== "SKIP") return null;
    return { respond: verdict === "RESPOND", reason: rest.join(" ").trim() };
  }

  /** The judge's model: the preset picked in Settings, else whatever the chat itself runs on. */
  async #judgePick(profile: string, ctx: ProfileContext, sessionId: string | null, key: JudgeKey, chatId?: string): Promise<{ provider?: string; model?: string; effort?: string }> {
    const { presetId } = await this.#judge(profile, key);
    if (presetId) {
      const preset = (await this.modelsService.presets(profile)).find(p => p.id === presetId);
      if (preset) return preset.pick;
      console.error(`judge: preset ${presetId} is gone; using the chat's model`);
    }
    const session = sessionId ? await this.runtime.store.getSession(sessionId) : null;
    if (!session) return chatId ? this.modelsService.turnModel({ session: { source: "slack", chat_id: chatId, provider: null, model: null } }, ctx) : {};
    const pick = this.modelsService.turnModel({ session }, ctx);
    return { provider: pick.provider, model: pick.model, effort: await this.modelsService.resolveEffort({ session }, ctx, pick.effort) };
  }

  async #judge(profile: string, key: JudgeKey): Promise<{ presetId?: string }> {
    return { presetId: await this.runtime.store.getKv(`${key}:${profile}`) || undefined };
  }

  async #setJudge(profile: string, key: JudgeKey, body: unknown): Promise<void> {
    const parsed = ModelBodySchema.parse(body ?? {});
    if (!parsed.reset && !parsed.presetId) throw new Error("Pick a preset for the judge");
    if (parsed.presetId && !(await this.modelsService.presets(profile)).some(p => p.id === parsed.presetId)) throw new Error("No preset with that ID");
    await this.runtime.store.setKv(`${key}:${profile}`, parsed.reset ? "" : parsed.presetId!);
  }

  async slackJudge(profile: string) {
    return { ...await this.#judge(profile, "slack_judge_preset"), names: await slackNames(this.runtime.store, profile) };
  }
  async setSlackJudge(profile: string, body: unknown) {
    const { names } = z.looseObject({ names: z.unknown().optional() }).parse(body ?? {});
    if (names !== undefined) return setSlackNames(this.runtime.store, profile, names);
    return this.#setJudge(profile, "slack_judge_preset", body);
  }
  commentJudge(profile: string) { return this.#judge(profile, "comment_judge_preset"); }
  setCommentJudge(profile: string, body: unknown) { return this.#setJudge(profile, "comment_judge_preset", body); }
}
