/** What a module is and the only way it reaches the core. Modules import from here and their own folder, nothing else. */
import type { Delegation } from "../delegation/types.ts";
export type { Delegation };
import type { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import type { AccessList } from "../../../../agent/src/db/access.ts";
import type { LogRow, PlatformEvent } from "../../../../agent/src/db/platform-log.ts";
import type { Vote } from "../../../../agent/src/db/votes.ts";
import type { InboundAccepted, InboundMessage, SlackJudgeInput, SlackVerdict, TurnOutput, TurnSink } from "../runtime.ts";
import type { ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import type { RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { ChatLiveness } from "../desktops/manager.ts";
import type { CredentialProvider } from "../auth/providers.ts";
export {
  baseDomain,
  extractHost,
  filterLogins,
  isGooglePropertyHost,
  sanitizeUri,
  type CredentialProvider,
  type LoginMethod,
  type LoginSecret,
  type LoginSummary,
  type ProviderListResult,
} from "../auth/providers.ts";
export { generateTotp } from "../auth/totp.ts";

export type { ToolContext } from "../../../../agent/src/providers/types.ts";
export { captureCommand, grantDesktopAccess, lockSeat, privateAccess, privateHost, protectedSeat, sharedGeneration } from "../desktops/privacy.ts";
export { clearDesktopPointer, getDesktopPointer, reportDesktopPointer } from "../desktops/pointer.ts";
export type { DesktopInput, SkydiveActivity, SkydiveAnnotation, SkydiveAnnotations, SkydiveCursor, SkydivePoint, SkydiveStatus } from "../desktops/request.ts";
export { HANDOFF_HIDDEN } from "../../../../agent/src/agent/loop.ts";
export { viewDesktop, registerSkydive, withPrivateDesktop, type DesktopLease, type DiveLease, type MachineLease } from "../desktops/viewer.ts";
export { assertDesktopAccess, reapDesktops, waylandEnv, type Desktop, type DesktopManager } from "../desktops/manager.ts";
export { desktopManager } from "../desktops/reaper.ts";
export { run, which } from "../../../../agent/src/tools/shared.ts";
export { createDesktopTools } from "../tools/desktop.ts";
export { DOC_MIME, type DriveChange, type DriveComment, type DriveCommentReply, type DriveFileMeta, FOLDER_MIME, googleBackendFor, inaccessibleDriveItem, RealGoogleBackend, SHEET_MIME, SLIDES_MIME } from "../docs/google.ts";
export { googleClient, googleSettings } from "../../../../agent/src/providers/google-oauth.ts";
export { DEFAULT_ERP_API_URL, DEFAULT_ERP_SERVER_NAME, erpBaseUrl } from "../docs/erp.ts";
export { type FetchLike, HttpStatusError } from "../docs/http.ts";
export { Fernet } from "../../../../agent/src/vault/fernet.ts";
export { documentSettings, scheduleDocuments } from "./documents.ts";
export { driveProvider } from "../docs/sync-drive.ts";
export { erpProvider, erpConfigured } from "../docs/sync-erp.ts";
export { voteOf, type Vote } from "../../../../agent/src/db/votes.ts";
export type { InboundAccepted, InboundFile, InboundMessage, SlackJudgeInput, SlackVerdict, TurnOutput, TurnSink } from "../runtime.ts";
export { acceptsOffer, draftStamp, ownerOffer } from "../delegation/slack-followup.ts";
export { workspaceEnabled } from "../delegation/people.ts";
export { draftRequester, profileScope, slackProfile } from "../delegation/slack-profiles.ts";
export { slackSettings, type AppConfig } from "../../../../agent/src/config/index.ts";
export { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
export { chunkText, extractMediaLines, TURN_FAILED_NOTE } from "../transports/text.ts";
export { saysName, slackNames } from "../transports/slack-names.ts";
export { SLACK_NO_REPLY, slackSenderHint, slackSilenceHint } from "../transports/slack-silence.ts";

export const GOOGLE_BLOCK = "nako_google_answer";

// Slack returns the section's block_id in history, including inside forwarded messages.
export function includesGoogleAnswer(message: unknown) {
  return JSON.stringify(message).includes(`"block_id":"${GOOGLE_BLOCK}"`);
}

/** How Portal shows a setting; set with `.meta({ label, kind })` as the last call on the field. Add a static `setupPrompt` for Copy and Ask. */
export type FieldKind = "text" | "longtext" | "number" | "switch" | "list" | "secret" | "preset";

export type ThreadEvent = "turn_finished" | "session_archived" | "session_moved";
/** `to` is the thread a moved one continues in. */
export type ThreadEventInfo = { session: string; to?: string; outcome?: string };

/** The chat a turn runs in, as a module's prompt hint sees it. */
export type ModuleChat = { session: string; source: string; chatId: string | null; userId: string | null; dive?: (checkAccess: () => Promise<void>, allowSilent: boolean) => void };

export type { LogRow };
export type LogEvent = PlatformEvent & { channelName?: string };

/** Where a message for a chat platform goes; no chat means the platform's home channel. */
export type ChatTarget = { chatId: string | null; threadId?: string | null };

export type RequestAudience = Pick<NonNullable<InboundMessage["slackEvent"]>, "team" | "internal" | "workspace">;
export type RequestDestination = {
  chat: string; user: string; thread: string | null;
  external: (Omit<NonNullable<InboundMessage["platformMessage"]>, "text"> & { linkedTurn?: string }) | null;
};
export type RequestReply = RequestDestination & {
  id: string; text: string;
  files?: { filename: string; bytes: Buffer<ArrayBuffer> }[];
  claim(): Promise<boolean>;
};

/** How the core reaches a chat platform a module connects: cron and send_message deliver through it, and a resumed turn replies through its sink. */
export type ChatConnector = {
  verifyRequest?(destination: RequestDestination): Promise<"blocked" | "queued" | { audience?: RequestAudience }>;
  replyToRequest?(reply: RequestReply): Promise<"sent" | "blocked" | "queued">;
  deliver(to: ChatTarget, text: string, blocks?: Array<Record<string, unknown>>): Promise<unknown>;
  sink(chatId: string, replyThread?: string | null, workspace?: RequestAudience["workspace"]): TurnSink;
  /** A known DM's delivery channel, for connectors that offer alert destinations. */
  dmChannel?(chatId: string): string | null;
  /** Open the selected user's DM only when actually sending. */
  directMessage?(userId: string): Promise<string>;
  resolveRecipient?(name: string): Promise<string | undefined>;
  sendDirectText?(user: string, text: string, id: string, verify: () => Promise<boolean>, ownerRelay?: boolean, jpeg?: Buffer<ArrayBuffer>): Promise<void | { channel: string; id: string }>;
  /** A channel's display name for the Gateway log. */
  channelName?(channel: string): Promise<string | null>;
  /** A channel's or thread's recent messages straight from the platform, for history from before the Gateway log. */
  history?(channel: string, thread: string | null | undefined, limit: number): Promise<unknown[]>;
};

/** Chats on a platform, for a module that brings messages in. */
export type ModuleChats = {
  /** Starts a turn for the message, or joins the one running in its chat. */
  accept(message: Omit<InboundMessage, "accountId">, sink?: TurnSink, options?: { steer?: boolean }): Promise<{ accepted: InboundAccepted; done: Promise<TurnOutput> }>;
  /** Saves the message to its chat without a turn. */
  record(message: Omit<InboundMessage, "accountId">): Promise<{ sessionId: string; rowId: number }>;
  find(platform: string, chatId: string): Promise<{ id: string; hidden: number; archived: number; chat_type: string | null } | null>;
  ensure(platform: string, chatId: string, options?: { chatType?: string; title?: string }): Promise<{ id: string }>;
};

/** Raw kv rows a module kept before it was a module, read and written as they are so a rollback still finds them; only keys that start with its name. */
export type LegacyKv = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
};

export type ReplyVotes = {
  cast(vote: { platform: string; channel: string; messageId: string; voter: string; voterName: string | null; vote: Vote; text?: string | null }): Promise<void>;
  retract(platform: string, channel: string, messageId: string, voter: string, vote?: Vote): Promise<void>;
  /** Ties messages the bot sent to the chat turn that wrote them, so votes on them find it. */
  rememberSent(platform: string, channel: string, messageIds: readonly string[], session: string): Promise<void>;
};

export type ModuleStore = {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  deleteIfEqual(key: string, value: unknown): Promise<boolean>;
  list<T>(prefix: string): Promise<Array<{ key: string; value: T }>>;
};

/** What a module's tools can use, whether or not the module's own work runs in this process. */
export type ModuleActions<S = Record<string, unknown>> = {
  readonly rootHome: string;
  readonly chatLiveness: ChatLiveness;
  readonly settings: S;
  readonly store: ModuleStore;
  /** A vault secret one of this module's `secret` settings names. */
  secret(name: string): string | null;
  /** The ids on one of the access lists, like slack-admins. */
  access(list: AccessList): Promise<string[]>;
  /** A value from .env, like SLACK_BOT_TOKEN. */
  env(name: string): string | undefined;
  /** Whether a session is a Portal thread that can take messages. */
  isThread(session: string): Promise<boolean>;
  /** The session continuing a Portal thread after handoffs, including archived reviews. */
  currentThread(session: string): Promise<string | null>;
  /** The last turn was this delivery and failed before the provider sent any events. */
  failedToStart(session: string, key: string, includeThreadStart: boolean): Promise<boolean>;
  /**
   * Sends a message into a thread, or the thread it was handed off to. Resolves once the message is
   * saved for delivery, which is retried; each key goes out once. A thread that refuses it for
   * `giveUpAfterMs` loses it to the inbox. `notifyOnly` posts without starting a turn.
   */
  sendToThread(session: string, text: string, key: string, options?: { giveUpAfterMs?: number; notifyOnly?: boolean }): Promise<void>;
  /** Withdraw a queued message for this module. A turn already started must be stopped separately. */
  cancelDelivery(key: string): Promise<void>;
  /** Starts a thread and returns its session id; the same key returns the thread it already started. */
  startThread(thread: { key: string; title: string; text: string; preset: string; archived?: boolean }): Promise<string>;
  /** Asks the comment judge picked in Settings, else the session's own model, whether to act on something; null when it couldn't decide. */
  judge(ask: { session: string; instructions: string; text: string }): Promise<{ respond: boolean; reason: string } | null>;
  /** The config, read now. */
  config(): Promise<AppConfig>;
  /** Titles of enabled credential provider modules (e.g. Bitwarden, 1Password). */
  credentialProviderTitles?(config: AppConfig): string[];
  /** Posts to the owner's inbox. */
  notify(text: string): Promise<void>;
  /** Posts to a send_message target, like slack:C123 or portal:inbox. */
  post(target: string, text: string): Promise<void>;
  /** Adds a row to the gateway log, which context search reads too. A message already logged isn't logged again. */
  log(event: LogEvent): Promise<void>;
};

export type ModuleContext<S = Record<string, unknown>> = ModuleActions<S> & {
  slackGoogle?: (user: string, identity: string) => Promise<{ accountId: string; revision: string } | null>;
  slackWorkspace?: (config: AppConfig, user: string, identity: string, channel: string) => Promise<boolean>;
  /** A current member's chat generation, never an owner credential. */
  binding(userId: string): Promise<string | null>;
  requestAdmission?(user: string, name: string): Promise<boolean>;
  /** Only deliver directly to the verified sender, never through the agent or platform log. */
  linkCode(userId: string): Promise<string | null>;
  containsCode(message: unknown): Promise<boolean>;
  /** Messages and delivery decisions from this module, never agent turns or tool calls. */
  recentEvents(channel: string, thread?: string): Promise<LogRow[]>;
  readonly noDocSync?: boolean;
  on(event: ThreadEvent, handler: (info: ThreadEventInfo) => void | Promise<void>): void;
  /** Answers POST /modules/<module>/<path> on the local API. The request isn't authenticated: check its signature, and answer 401 when it's wrong. */
  webhook(path: string, handler: (request: Request) => Promise<Response>): void;
  /** Runs a handler on a timer; a run still going is never overlapped. */
  every(ms: number, handler: () => Promise<void>): void;
  /** Makes a chat platform reachable from the core until the module stops. `bot` names the platform's own account. */
  connect(platform: string, connector: ChatConnector): { bot(id: string): void };
  /** Runs a message through the agent and tells `sink` what the turn does. */
  inbound(message: Omit<InboundMessage, "accountId">, sink: TurnSink): Promise<TurnOutput>;
  /** Transcribe a short WAV with Portal's local speech model. */
  transcribe(wav: Uint8Array): Promise<string>;
  votes: ReplyVotes;
  chats: ModuleChats;
  /** Only the live state of the requested Portal threads, never tools or message contents. */
  threadStates(ids: Set<string>): Map<string, "running" | "waiting">;
  kv: LegacyKv;
  /** The Slack judge, when the agent has one: whether Nako should answer a message; null when it couldn't decide. */
  judgeSlack?: (input: SlackJudgeInput) => Promise<SlackVerdict | null>;
  /** What this module's `suspend` returned in the Nako that handed over to this one; read once. */
  resumed<T>(): T | null;
};

export type NakoModule<T extends z.ZodObject = z.ZodObject> = {
  /** Its config key, its folder, and the prefix of its tool names. */
  name: string;
  title: string;
  settings: T;
  /** A log source that is not a chat connector. */
  logSource?: { id: string; label: string };
  /** Resolve a personal account without connecting or granting access. */
  account?: (ctx: ModuleActions<z.output<T>>, id: string) => Promise<string>;
  /** Where its data already was before it was a module. */
  storePrefix?: string;
  validate?: (ctx: ModuleActions<z.output<T>>, config: AppConfig) => string | null;
  mcp?: (ctx: ModuleActions<z.output<T>>, config: AppConfig, enabled: boolean) => ModuleMcpServer;
  /** A credential provider plugged into Nako's unified desktop browser sign-in tools. */
  credentials?: (ctx: ModuleActions<z.output<T>>) => CredentialProvider;
  tools?: (ctx: ModuleActions<z.output<T>>) => RegisteredTool[];
  delegatedTools?: (ctx: ModuleActions<z.output<T>>, scope: Delegation) => RegisteredTool[];
  /** What Portal's own pages can ask of it. */
  methods?: (ctx: ModuleActions<z.output<T>>, config: AppConfig) => Record<string, (...args: unknown[]) => Promise<unknown>>;
  /** Text added to the system prompt of a chat; the module checks the chat's source itself. */
  prompt?: (ctx: ModuleActions<z.output<T>>, chat: ModuleChat) => string | undefined | Promise<string | undefined>;
  /** Whether a chat gets only guest tools and no owner-only instructions; asked whether or not the module is on. */
  restricted?: (ctx: ModuleActions<z.output<T>>, chat: ModuleChat) => boolean | Promise<boolean>;
  /**
   * Normally runs only in the serving process. A preparing socket waits for activation.
   * On handover `suspend` replaces `stop` and returns what the next Nako's `ctx.resumed()` gets.
   */
  start: (ctx: ModuleContext<z.output<T>>, preparing?: boolean) => Promise<{
    stop?: () => void;
    suspend?: () => unknown;
    /** A socket opened before takeover must wait for commit before accepting events. */
    checkReady?: () => void;
    activate?: () => void;
  }>;
};

export function defineModule<T extends z.ZodObject>(module: NakoModule<T>): NakoModule {
  return module as unknown as NakoModule;
}
