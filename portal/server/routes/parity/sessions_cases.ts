/** Scenarios for the chat routes: hub state, store rows and a scripted backend, then requests. */
import type { ChatStatus, HubRequest } from "../../hub/api.ts";

type Row = Record<string, unknown>;
export type Scenario = {
  name: string;
  world?: { sessions?: Row[]; archived_sessions?: Row[]; threads?: Record<string, Row | null>; chats?: Record<string, string | null> };
  groups?: { name: string; chats?: string[] }[];
  thread_meta?: Record<string, { task_state?: string | null; summary?: string }>;
  meta?: Record<string, unknown>;
  hub?: { running?: string[]; unread?: string[]; inboxes?: string[] | null; connected?: boolean; status?: Record<string, ChatStatus>; titles?: Record<string, unknown>; requests?: Record<string, HubRequest> };
  requests: { method?: string; path: string; signed_in?: boolean }[];
};

const A = "20261202_010101_aaaaaa", B = "20261202_010101_bbbbbb", C = "20261202_010101_cccccc", INBOX = "20261202_010101_inboxx";
const row = (id: string, chat: string | null, extra: Row = {}): Row => ({ id, title: `chat ${id.slice(-3)}`, preview: "hi", started_at: 1_700_000_000, message_count: 2, pinned: false, chat_id: chat, ...extra });
const sessions = [
  row(A, "chat-a"),
  row(B, "chat-b", { title: "", preview: '[From another thread, not typed by the user: "lead" (session x)]\n\nwork on it', pinned: 1 }),
  row(C, "chat-c", { title: null, preview: null, started_at: null, message_count: null }),
  row(INBOX, "inbox", { title: "Notifications", message_count: 7 }),
];
const messages = (n: number) => Array.from({ length: n }, (_, i) => ({
  role: i % 3 === 2 ? "tool" : i % 3 === 0 ? "user" : "assistant",
  text: i % 3 === 1 ? `reply ${i} MEDIA:/tmp/parity/file-${i}.png` : `message ${i}`,
  row_id: i + 1, timestamp: 1_700_000_000 + i, result: "kept off the app", secret: "not shown",
}));
const threads = {
  [A]: { title: "chat aaa", messages: messages(70), source: "portal" },
  [INBOX]: { title: "Notifications", messages: [{ role: "user", text: "a post", timestamp: 1_700_000_001.5 }, { role: "assistant", text: "[SILENT]" }] },
  [C]: { title: "renamed", messages: [], source: "slack" },
};
const world = { sessions, threads, chats: { [A]: "chat-a", [INBOX]: "inbox", [C]: "chat-c" }, archived_sessions: [row("old", "chat-old"), { id: "older", preview: "p" }] };
const page = (query = "") => ({ path: `/api/sessions/${A}${query}` });

export const scenarios: Scenario[] = [
  {
    name: "the chat list, signed in and out, offline, and archived only",
    world,
    hub: { status: { [A]: "working" }, unread: [B] },
    requests: [{ path: "/api/sessions" }, { path: "/api/sessions", signed_in: false }, { path: "/api/sessions?archived=only" }, { path: "/api/sessions?archived=yes" }],
  },
  { name: "offline: the list answers 503", world, hub: { connected: false }, requests: [{ path: "/api/sessions" }, { path: "/api/sessions?archived=only" }] },
  {
    name: "grouped chats get a group and a status from the hub or their saved state",
    world,
    groups: [{ name: "launch", chats: ["chat-a", "chat-b", "chat-c"] }, { name: "empty" }],
    thread_meta: { "chat-c": { task_state: "waiting", summary: "x" } },
    hub: { running: [B], requests: { r1: { id: "r1", method: "approval", params: {}, session: A } } },
    requests: [{ path: "/api/sessions" }],
  },
  {
    name: "grouped chats: needs-you status, an explicit done, and idle",
    world,
    groups: [{ name: "launch", chats: ["chat-a", "chat-b", "chat-c"] }],
    thread_meta: { "chat-b": { task_state: "done" } },
    hub: { status: { [A]: "needs you", [C]: "working" } },
    requests: [{ path: "/api/sessions" }],
  },
  {
    name: "the notifications chat is unread until opened",
    world,
    meta: { [`seen:${INBOX}`]: 3, [`seen:${A}`]: 99 },
    requests: [{ path: "/api/sessions" }, { path: `/api/sessions/${INBOX}` }, { path: "/api/sessions" }],
  },
  {
    name: "a seen mark stored as a float",
    world,
    meta: { [`seen:${INBOX}`]: 7.0 },
    requests: [{ path: "/api/sessions" }],
  },
  {
    name: "opening a chat: the last page, before, since, and the shown fields only",
    world,
    requests: [page(), page("?before=40"), page("?since=65"), page("?since=0&before=3"), page("?before=0"), page("?since=999"), page("?before=")],
  },
  {
    name: "bad positions and ids",
    world,
    requests: [page("?before=-1"), page("?before=1.5"), page("?since=%C2%B2"), page("?since=%E2%91%A0"), page("?before=%D9%A3"), page(`?before=${"1".repeat(4301)}`), page(`?before=${"1".repeat(4300)}`), page("?before=+1"),
      { path: "/api/sessions/bad%20id" }, { path: `/api/sessions/${"a".repeat(121)}` }, { path: "/api/sessions/nope" }, { path: `/api/sessions/${A}`, signed_in: false }],
  },
  {
    name: "opening while offline still reads the transcript, and before the first listing",
    world,
    hub: { connected: false, inboxes: null, titles: { [C]: "old title" } },
    requests: [page(), { path: `/api/sessions/${INBOX}` }, { path: `/api/sessions/${C}` }],
  },
  {
    name: "opening once the inboxes are known skips the relisting for other chats",
    world,
    hub: { inboxes: [INBOX] },
    requests: [page("?before=5"), { path: `/api/sessions/${INBOX}` }],
  },
];
