/** What a module is and the only way it reaches the core. Modules import from here and their own folder, nothing else. */
import type { z } from "zod";
import type { AccessList } from "../db/access.ts";
import type { PlatformEvent } from "../db/platform-log.ts";
import type { RegisteredTool } from "../tools/registry.ts";

export { DOC_MIME, type DriveComment, type DriveCommentReply, type DriveFileMeta, googleBackendFor, SHEET_MIME, SLIDES_MIME } from "../docs/google.ts";
export { hasDocSyncConfigured, runDocSyncCycle } from "../docs/sync.ts";
export { defineTool, type RegisteredTool } from "../tools/registry.ts";

/** How Portal shows a setting; set with `.meta({ label, kind })` as the last call on the field. */
export type FieldKind = "text" | "longtext" | "number" | "switch" | "list" | "secret" | "preset";

export type ThreadEvent = "turn_finished" | "session_archived" | "session_moved";
/** `to` is the thread a moved one continues in. */
export type ThreadEventInfo = { session: string; to?: string; outcome?: string };

/** The chat a turn runs in, as a module's prompt hint sees it. */
export type ModuleChat = { session: string; source: string; chatId: string | null; userId: string | null };

export type LogEvent = Omit<PlatformEvent, "profile">;

export type ModuleStore = {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list<T>(prefix: string): Promise<Array<{ key: string; value: T }>>;
};

/** What a module's tools can use, whether or not the module's own work runs in this process. */
export type ModuleActions<S = Record<string, unknown>> = {
  readonly profile: string;
  readonly profileHome: string;
  readonly settings: S;
  readonly store: ModuleStore;
  /** A vault secret one of this module's `secret` settings names. */
  secret(name: string): string | null;
  /** The ids on one of the profile's access lists, like slack-admins. */
  access(list: AccessList): Promise<string[]>;
  /** A value from the profile's .env, like SLACK_BOT_TOKEN. */
  env(name: string): string | undefined;
  /** Whether a session is a Portal thread that can take messages. */
  isThread(session: string): Promise<boolean>;
  /**
   * Sends a message into a thread, or the thread it was handed off to. Resolves once the message is
   * saved for delivery, which is retried; each key goes out once. A thread that refuses it for
   * `giveUpAfterMs` loses it to the inbox.
   */
  sendToThread(session: string, text: string, key: string, options?: { giveUpAfterMs?: number }): Promise<void>;
  /** Starts a thread and returns its session id; the same key returns the thread it already started. */
  startThread(thread: { key: string; title: string; text: string; preset: string; archived?: boolean }): Promise<string>;
  /** Asks the comment judge picked in Settings, else the session's own model, whether to act on something; null when it couldn't decide. */
  judge(ask: { session: string; instructions: string; text: string }): Promise<{ respond: boolean; reason: string } | null>;
  /** Posts to the profile's inbox. */
  notify(text: string): Promise<void>;
  /** Posts to a send_message target, like slack:C123 or portal:inbox. */
  post(target: string, text: string): Promise<void>;
  /** Adds a row to the gateway log, which context search reads too. A message already logged isn't logged again. */
  log(event: LogEvent): Promise<void>;
};

export type ModuleContext<S = Record<string, unknown>> = ModuleActions<S> & {
  on(event: ThreadEvent, handler: (info: ThreadEventInfo) => void | Promise<void>): void;
  /** Answers POST /modules/<module>/<path> on the local API. The request isn't authenticated: check its signature, and answer 401 when it's wrong. */
  webhook(path: string, handler: (request: Request) => Promise<Response>): void;
  /** Runs a handler on a timer; a run still going is never overlapped. */
  every(ms: number, handler: () => Promise<void>): void;
};

export type NakoModule<T extends z.ZodObject = z.ZodObject> = {
  /** Its config key, its folder, and the prefix of its tool names. */
  name: string;
  title: string;
  settings: T;
  /** Where its data already was before it was a module. */
  storePrefix?: string;
  tools?: (ctx: ModuleActions<z.output<T>>) => RegisteredTool[];
  /** What Portal's own pages can ask of it. */
  methods?: (ctx: ModuleActions<z.output<T>>) => Record<string, (...args: unknown[]) => Promise<unknown>>;
  /** Text added to the system prompt of a chat; the module checks the chat's source itself. */
  prompt?: (ctx: ModuleActions<z.output<T>>, chat: ModuleChat) => string | undefined | Promise<string | undefined>;
  /** Runs once per profile with the module on, in the newest process only. */
  start: (ctx: ModuleContext<z.output<T>>) => Promise<{ stop?: () => void }>;
};

export function defineModule<T extends z.ZodObject>(module: NakoModule<T>): NakoModule {
  return module as unknown as NakoModule;
}
