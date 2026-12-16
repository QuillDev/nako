/** Gateway runtime. Standalone callers use CoreRuntime directly. */
import { CoreRuntime, type ActiveTurnSnapshot, type CoreFacade, type CoreRuntimeOptions, type InboundMessage, type TurnSink } from "../../../agent/src/agent/runtime.ts";
import { GatewayView } from "../../../agent/src/db/gateway-view.ts";
import { VoteStore } from "../../../agent/src/db/votes.ts";
import { AccessStore } from "../../../agent/src/db/access.ts";

import { memberChat } from "./policy.ts";

export * from "../../../agent/src/agent/runtime.ts";

export interface AgentRuntimeFacade extends CoreFacade {
  /** Whether Nako should answer a Slack message; null when the judge couldn't decide. */
  judgeSlack?: (input: SlackJudgeInput) => Promise<SlackVerdict | null>;
  /** The preset the Slack judge runs on (none means each chat's own model) and the names Nako goes by in Slack. */
  slackJudge?: () => Promise<{ presetId?: string; names: string[] }>;
  setSlackJudge?: (body: unknown) => Promise<void>;
  /** Whether Nako should act on a Drive comment; null when the judge couldn't decide. */
  judgeComment?: (input: { sessionId: string; instructions: string; text: string }) => Promise<SlackVerdict | null>;
  /** The preset the Drive comment judge runs on; no preset means it uses the home thread's model. */
  commentJudge?: () => Promise<{ presetId?: string }>;
  setCommentJudge?: (body: unknown) => Promise<void>;
}

/** `sessionId` is null while the message has no chat yet; `chatId` is the one it would get. */
export type SlackJudgeInput = { sessionId: string | null; chatId: string; channel: string; recent: string; message: string; tagged: boolean };
export type SlackVerdict = { respond: boolean; reason: string };

export type RuntimeOptions = CoreRuntimeOptions & { facade?: AgentRuntimeFacade };

export class NakoRuntime extends CoreRuntime {
  declare facade: AgentRuntimeFacade;
  readonly gatewayView: GatewayView;
  readonly votes: VoteStore;
  readonly access: AccessStore;

  constructor(options: RuntimeOptions) {
    super(options);
    this.gatewayView = new GatewayView(this.store);
    this.votes = new VoteStore(this.store);
    this.access = new AccessStore(this.store);
  }

  // Steering skips the facade. Check before saving files, joining locally or relaying.
  async checkInbound(message: InboundMessage) {
    const accountId = message.accountId ?? "default";
    const member = await memberChat(this, accountId, message.platform, message.userId ?? null, message.chatId);
    if (member) {
      const command = message.text.trim();
      if (message.files?.length || message.sender || message.workdir || message.provider || message.model || message.preset ||
          message.enabledToolsets || message.reasoningEffort || (message.trigger && message.trigger !== "message") ||
          (command !== "/stop" && /^(?:\/|!model(?:\s|$))/.test(command))) throw new Error("Send text only");
      const session = await this.findChat(message.platform, message.chatId, accountId);
      if (session?.hidden) throw new Error("Member chat unavailable");
    }
  }

  override async acceptInbound(message: InboundMessage, sink?: TurnSink) {
    await this.checkInbound(message);
    return super.acceptInbound(message, sink);
  }

  protected override sourcePolicy(platform: string) {
    if (platform === "cron") return { trigger: "cron" as const, resumable: false };
    return { nameChats: platform === "portal" };
  }

  activePortalTurns(): ActiveTurnSnapshot[] {
    return this.activeTurnsFor("portal");
  }
}
