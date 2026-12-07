/** Shared types for the portal Hub, browser WebSocket frames, and backend RPC methods. */

export type Json = unknown;
export type JsonObject = Record<string, unknown>;

export type AgentCall = (method: BackendMethod, ...args: unknown[]) => Promise<unknown>;

export type BackendMethod =
  | "agent_errors" | "turn_timings" | "turn_timeline" | "search_sessions" | "sessions" | "archived_sessions"
  | "thread_page" | "thread_status" | "last_reply" | "chat_of" | "chats_of" | "title_of" | "session_of" | "sessions_of" | "set_title" | "set_archived" | "is_archived" | "set_pinned"
  | "set_yolo" | "commands" | "processes" | "process_log" | "sign_off" | "sign_off_models" | "sign_off_model"
  | "set_sign_off_model" | "profiles" | "use_profile" | "models" | "model" | "usage" | "use_reset" | "secrets"
  | "secret" | "set_secret" | "remove_secret" | "providers" | "set_provider_key" | "remove_provider_key"
  | "start_provider_signin" | "provider_signin" | "start_account_signin" | "finish_account_signin"
  | "account_signin" | "cancel_account_signin" | "remove_account" | "mcp_servers" | "mcp_catalog" | "mcp_install"
  | "mcp_add" | "mcp_set_enabled" | "mcp_remove" | "mcp_test" | "mcp_set_tools" | "mcp_start_signin" | "mcp_signin"
  | "mcp_cancel_signin" | "mcp_oauth_callback" | "model_options" | "set_model_options" | "session_model"
  | "chat_votes" | "set_vote" | "slack_judge" | "set_slack_judge" | "gateway_log" | "gateway_filters"
  | "gateway_message" | "gateway_context" | "active_turns"
  | "docs_list" | "docs_read" | "docs_search" | "docs_asset" | "desktops" | "desktop_stop" | "desktop_purge"
  | "restart_work" | "restart_thread" | "gateway_handoff" | "new_thread" | "adopt" | "inbound" | "resolve" | "set_session_model";

export type McpWrite = "mcp_install" | "mcp_add" | "mcp_set_enabled" | "mcp_remove" | "mcp_set_tools" | "mcp_start_signin" | "mcp_cancel_signin";

export interface HubClient {
  sendText(raw: string): Promise<void>;
}

export type ChatStatus = "working" | "needs you" | "done" | "failed";
export type Alert = (session: string, title: string, text: string) => void;

export type StatusFrame = { kind: "status"; session: string; status: ChatStatus; unread: boolean };
export type StickerFrame = { kind: "sticker"; mood: "needs-you" | "working" | "idle"; working: number; finished: number };
export type AlertFrame = { kind: "alert"; title: string; body: string; session: string };

export type LiveMessage = { id: string; text: string; after: number };
export type LiveTool = { id: string; name: string; context: string; state: string };
export type LiveView = { messages: LiveMessage[]; tools: LiveTool[] };
export type QueuedMessage = { id: string; text: string; timestamp: number };

export type EventPayloads = {
  "message.start": Record<string, never>;
  "message.complete": { status: "complete" | "error" };
  "message.queued": QueuedMessage;
  "message.steered": { id: string; row_id?: Json };
  "gateway.message": { id: string; text: string };
  tool: LiveTool;
  "turn.synced": { running: true; live: LiveView; queued: QueuedMessage[] };
  signoff: { text: string };
};
export type EventFrame = { [T in keyof EventPayloads]: { session: string; kind: "event"; type: T; payload: EventPayloads[T] } }[keyof EventPayloads];

export type RequestView = { id: string; method: string; params: JsonObject; answerable: boolean };
export type RequestFrame = { session: string; kind: "request"; request: RequestView };
export type RequestClosedFrame = { session: string; kind: "request.closed"; id: string };

export type ChangedFrame =
  | { kind: "sessions.changed" }
  | { kind: "secrets.changed" }
  | { kind: "providers.changed" }
  | { kind: "mcp.changed" }
  | { kind: "prs.changed" }
  | { kind: "model.changed"; session: string }
  | { kind: "session.moved"; from: string; to: string }
  | { kind: "profile.changed"; profile: Json }
  | { kind: "hub.connected"; hermes: Json }
  | { kind: "hub.disconnected" }
  | { kind: "status.synced" }
  | { kind: "agent.build"; hermes: Json }
  | ({ kind: "backend.changed" } & JsonObject)
  | ({ kind: "stack" } & JsonObject);

export type Frame = StatusFrame | StickerFrame | AlertFrame | EventFrame | RequestFrame | RequestClosedFrame | ChangedFrame;

export type HubRequest = { id: string; method: string; params: JsonObject; private?: Json; session: string } & JsonObject;

export type SessionRow = {
  id: string;
  chat: Json;
  title: Json;
  preview: string;
  started_at: Json;
  message_count: Json;
  source: "portal";
  notifications: boolean;
  pinned: boolean;
  status: ChatStatus | null;
  finished: boolean;
};

export type Opened = {
  session: string;
  source: Json;
  title: string;
  messages: JsonObject[];
  queued: QueuedMessage[];
  running: boolean;
  live?: LiveView;
  status: ChatStatus | null;
  requests: RequestView[];
  gateway: boolean;
  last_active: number | null;
};

export type Upload = { filename: string; content_type?: string; data: Uint8Array };

export type Sent =
  | { status: "queued"; id: string; timestamp: number }
  | { status: "started"; id: string; row_id?: Json; timestamp?: Json }
  | { status: "stopped" }
  | { status: "sent" };

export type ToolState = "running" | "done" | "failed" | (string & {});
export type SyncedTurn = { session?: Json; chat?: Json; tools?: JsonObject[]; queued?: JsonObject[] } & JsonObject;

export interface Hub {
  backend: AgentCall;
  alert: Alert;
  readonly clients: Set<HubClient>;
  readonly subscribers: Map<string, Set<HubClient>>;
  readonly viewing: Map<HubClient, string>;
  readonly looking: Set<HubClient>;
  readonly status: Map<string, ChatStatus>;
  readonly unread: Set<string>;
  readonly requests: Map<string, HubRequest>;
  readonly running: Set<string>;
  readonly titles: Map<string, string>;
  inboxes: Set<string> | null;
  readonly progress: Map<string, { messages: Map<string, LiveMessage>; tools: Map<string, LiveTool> }>;
  readonly queued: Map<string, QueuedMessage[]>;
  connected: boolean;
  hermesBuild: Json;
  signOffOn: boolean;
  readonly turnSessions: Map<string, [string, number]>;
  readonly commandTurns: Set<string>;

  notify(session: string, title: string, text: string): void;

  join(client: HubClient): void;
  leave(client: HubClient): void;
  watch(client: HubClient, session: string | null): void;
  look(client: HubClient, looking: boolean): void;
  seen(session: string | null | undefined): boolean;
  broadcast(message: Frame): Promise<void>;
  sticker(): StickerFrame;
  statusFrames(): StatusFrame[];

  searchSessions(query: string): Promise<unknown>;
  sessions(): Promise<SessionRow[]>;
  archived(): Promise<{ id: string; title: Json; started_at: Json }[]>;
  threadStatus(session: string, last: number, tools: number): Promise<Opened>;
  openPage(session: string, before: number | null, since: number | null): Promise<Opened & { start: number; cursor: number; next?: number }>;
  create(text: unknown, files?: Upload[], title?: string | null, cwd?: string | null, yolo?: boolean, archived?: boolean, sender?: unknown, model?: unknown): Promise<{ session: string } & JsonObject>;
  adopt(session: string): Promise<{ session: unknown }>;
  send(session: string, text: unknown, files?: Upload[], sender?: unknown, clientId?: string | null): Promise<Sent>;
  interrupt(session: string): Promise<{ ok: true }>;
  answer(requestId: unknown, result: JsonObject): Promise<{ ok: true }>;
  archive(session: string, archived?: boolean): Promise<{ ok: true }>;
  rename(session: string, title: unknown): Promise<{ ok: true }>;
  pin(session: string, pinned: unknown): Promise<void>;
  commands(): Promise<unknown>;
  processes(session: string): Promise<JsonObject[]>;
  processLog(session: string, procId: string, lines?: number): Promise<unknown>;
  sessionModel(session: string): Promise<JsonObject>;
  setSessionModel(session: string, body: unknown): Promise<JsonObject>;
  command(session: string, text: unknown): Promise<{ output: null; sent: true }>;

  secrets(): Promise<unknown>;
  secret(name: unknown): Promise<unknown>;
  setSecret(name: unknown, value: unknown, note?: unknown): Promise<void>;
  removeSecret(name: unknown): Promise<unknown>;
  secretsChanged(): Promise<void>;

  providers(): Promise<unknown>;
  setProviderKey(slug: unknown, value: unknown): Promise<void>;
  removeProviderKey(slug: unknown): Promise<void>;
  startProviderSignin(slug: unknown): Promise<unknown>;
  providerSignin(slug: unknown, session: unknown): Promise<unknown>;
  startAccountSignin(slug: unknown, target?: unknown): Promise<unknown>;
  finishAccountSignin(slug: unknown, attempt: unknown, code: unknown): Promise<unknown>;
  accountSignin(slug: unknown, attempt: unknown): Promise<unknown>;
  cancelAccountSignin(slug: unknown, attempt: unknown): Promise<void>;
  removeAccount(slug: unknown, account: unknown): Promise<void>;
  providersChanged(): Promise<void>;
  invalidateModels(): void;
  models(): Promise<unknown>;
  signOffModels(): Promise<unknown>;

  mcpServers(): Promise<unknown>;
  mcpCatalog(): Promise<unknown>;
  mcpTest(name: unknown): Promise<unknown>;
  mcpChange(method: McpWrite, ...args: unknown[]): Promise<unknown>;
  mcpSignin(flow: unknown): Promise<unknown>;
  mcpOauthCallback(name: unknown, code: unknown, state: unknown, error: unknown, iss: unknown): Promise<unknown>;
  mcpChanged(): Promise<void>;

  turnStarted(chat: string): Promise<void>;
  turnFinished(chat: string, outcome: string): Promise<void>;
  tool(session: string, callId: string, name: string, context: string, state: ToolState): Promise<void>;
  messageSteered(chat: string, messageId: unknown, rowId?: Json): Promise<void>;
  syncTurns(turns: SyncedTurn[] | null | undefined): Promise<void>;
  outgoing(chat: string, messageId: string, text: string): Promise<void>;
  ask(chat: string, request: { id: string; method: string; params: JsonObject } & JsonObject): Promise<void>;
  settle(requestId: string): Promise<void>;
}

export type HubCall = "turn_started" | "turn_finished" | "outgoing" | "ask" | "tool" | "message_steered" | "sync_turns" | "sessions_changed" | "secrets_changed" | "providers_changed" | "mcp_changed";
