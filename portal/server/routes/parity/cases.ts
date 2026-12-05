/** Group and loopback parity cases: each runs through the real Python handlers (driver.py) and
 * through routes/groups.ts and routes/local.ts (run.ts), step by step, with the same scripted hub. */
import type { Case, HubState, Step } from "./run.ts";

const A = "20261202_010000_aaaaaa", B = "20261202_010000_bbbbbb", C = "20261202_010000_cccccc", D = "20261202_010000_dddddd";
const j = (value: unknown) => JSON.stringify(value);
const post = (path: string, body?: unknown, extra: Partial<Step> = {}): Step => ({ method: "POST", path, body: body === undefined ? undefined : typeof body === "string" ? body : j(body), ...extra } as Step);
const getP = (path: string, extra: Partial<Step> = {}): Step => ({ method: "GET", path, ...extra } as Step);
const local = (step: Step): Step => ({ ...step, app: "local" } as Step);
const both = (steps: Step[]): Step[] => [...steps, ...steps.map((s) => ("hub" in s ? s : { ...s, path: s.path.replace(/^\/api/, ""), app: "local" } as Step))];

const row = (id: string, title: string, o: Record<string, unknown> = {}) => ({
  id, chat: `chat-${id}`, title, preview: `preview of ${title}`, started_at: 1764600000, message_count: 3, source: "portal", notifications: false, pinned: false, status: null, finished: false, ...o,
});
const SESSIONS: HubState = {
  sessions: [row(A, "stock check"), row(B, "picking review", { pinned: true }), row(C, "tax forms", { started_at: 1764600100.5 }), row(D, "Review of PR 12", { preview: "" })],
  archived: [{ id: "20261202_010000_eeeeee", chat_id: "chat-arch", title: "", preview: "an old one", started_at: 1764500000, message_count: 1, pinned: false }],
  chats: { "20261202_010000_eeeeee": "chat-arch" },
};

/** Store-only writes and reads: create, update, delete, membership, thread meta, the list. */
function storeCases(): Case[] {
  return [
    {
      name: "groups: make, fill, rename, list and remove",
      hub: SESSIONS,
      steps: both([
        getP("/api/groups"),
        post("/api/groups", { name: "Warehouse app" }),
        post("/api/groups", { name: "Billing", goal: "  move billing  ", color: "teal" }),
        post(`/api/sessions/${A}/group`, { group: "Warehouse app" }),
        post(`/api/sessions/${B}/group`, { group: "warehouse APP" }),
        post(`/api/sessions/${C}/group`, { group: "Billing" }),
        getP("/api/groups"),
        post("/api/groups/Billing", { name: "Billing migration", color: "red" }),
        post("/api/groups/Billing%20migration", { goal: null }),
        post("/api/groups/Billing%20migration", { lead_session: C }),
        getP("/api/groups"),
        post(`/api/sessions/${A}/group`, { group: null }),
        post(`/api/sessions/${C}/meta`, { task_state: "waiting", summary: "  on  hold  ", links: [{ label: "PR", url: "https://github.com/o/r/pull/1", kind: "pr" }] }),
        getP("/api/groups"),
        post(`/api/sessions/${C}/meta`, { task_state: null, summary: null, links: [] }),
        post("/api/groups/Billing%20migration/remove", {}),
        getP("/api/groups"),
      ]),
    },
    {
      name: "groups: refusals change nothing",
      hub: SESSIONS,
      steps: both([
        post("/api/groups", { name: "Home server", color: "orange" }),
        post("/api/groups", { name: "home SERVER" }),
        post("/api/groups", { name: "   " }),
        post("/api/groups", { name: "Media", color: "pink" }),
        post("/api/groups", { name: "x".repeat(61) }),
        post("/api/groups", { name: "Media", goal: "g".repeat(501) }),
        post("/api/groups", { name: 5 }),
        post("/api/groups", [1, 2]),
        post("/api/groups", "not json"),
        post("/api/groups", "null"),
        post("/api/groups/nope", { name: "x" }),
        post("/api/groups/nope/remove", {}),
        post(`/api/sessions/${A}/group`, { group: "nope" }),
        post("/api/sessions/not%20a%20session/group", { group: "Home server" }),
        post("/api/sessions/20261202_unknown/group", { group: "Home server" }),
        post(`/api/sessions/${A}/meta`, [1]),
        post(`/api/sessions/${A}/meta`, { task_state: "sleeping" }),
        post(`/api/sessions/${A}/meta`, { summary: 5 }),
        post(`/api/sessions/${A}/meta`, { links: "x" }),
        post("/api/sessions/20261202_unknown/meta", { summary: "x" }),
        getP("/api/groups"),
      ]),
    },
    {
      name: "groups: signed out, bad origin, bad token, the gateway away",
      hub: SESSIONS,
      steps: [
        post("/api/groups", { name: "A" }, { cookie: false }),
        getP("/api/groups", { cookie: false }),
        post("/api/groups", { name: "A" }, { origin: "https://elsewhere.example.test" }),
        post("/api/groups", { name: "A" }, { origin: null }),
        local(getP("/groups", { token: "wrong" } as Partial<Step>)),
        local(getP("/groups", { token: null } as Partial<Step>)),
        local({ method: "PUT", path: "/groups" } as Step),
        local(getP("/nowhere")),
        post("/api/groups", { name: "Kept", lead_session: A }),
        { hub: { connected: false } },
        getP("/api/groups"),
        post("/api/groups", { name: "Offline", lead_session: B }),
        post(`/api/sessions/${A}/group`, { group: "Kept" }),
        post(`/api/sessions/${A}/meta`, { summary: "x" }),
        getP("/api/groups/Kept"),
        local(getP("/groups")),
        local(post(`/sessions/${A}/group`, { group: "Kept" })),
      ],
    },
    {
      name: "groups: the lead joins its group and leaves any other's lead",
      hub: SESSIONS,
      steps: both([
        post("/api/groups", { name: "One", lead_session: A }),
        post("/api/groups", { name: "Two", lead_session: A }),
        getP("/api/groups"),
        post("/api/groups/One", { lead_session: B }),
        post("/api/groups/One", { lead_session: "20261202_nochat" }),
        post(`/api/sessions/${B}/group`, { group: "Two" }),
        getP("/api/groups"),
        post("/api/groups/Two", { lead_session: "" }),
        post("/api/groups/Two", { lead_session: 7 }),
        getP("/api/groups"),
      ]),
    },
  ];
}

/** Status and counts without a state.db: what the hub says, and what the chat says about itself. */
function statusCases(): Case[] {
  const busy: HubState = {
    ...SESSIONS,
    status: { [A]: "working", [B]: "needs you", [C]: "done" },
    running: [D],
    requests: { "req-1": { id: "req-1", method: "approval", params: {}, session: C } },
  };
  return [{
    name: "groups: fallback statuses and overview without an inspector",
    hub: busy,
    steps: both([
      post("/api/groups", { name: "Ops", goal: "ship it", lead_session: A }),
      post(`/api/sessions/${B}/group`, { group: "Ops" }),
      post(`/api/sessions/${C}/group`, { group: "Ops" }),
      post(`/api/sessions/${D}/group`, { group: "Ops" }),
      post(`/api/sessions/${D}/meta`, { task_state: "waiting", summary: "waiting on CI" }),
      getP("/api/groups"),
      getP("/api/groups/Ops"),
      getP("/api/groups/ops/overview"),
      { hub: { status: {}, running: [], requests: {} } },
      getP("/api/groups"),
      getP("/api/groups/Ops"),
      getP("/api/groups/nope"),
    ]).concat([
      { hub: { chats: { "20261202_010000_eeeeee": "chat-arch" } } },
      local(post("/sessions/20261202_010000_eeeeee/group", { group: "Ops" })),
      local(getP("/groups/Ops")),
    ]),
  }];
}

/** Overview through the read-only state.db inspector. */
function inspectorCases(): Case[] {
  const NOW = 1764633600.25;
  const sql = `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, chat_id TEXT, title TEXT, archived INTEGER DEFAULT 0,
  auto_archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0, message_count INTEGER DEFAULT 0, started_at REAL,
  last_activity_at REAL, last_activity_description TEXT, git_branch TEXT, cwd TEXT, parent_session_id TEXT);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, tool_call_id TEXT,
  tool_name TEXT, timestamp REAL, display_kind TEXT, active INTEGER DEFAULT 1, observed INTEGER DEFAULT 0);
CREATE TABLE session_turn_leases (conversation_id TEXT PRIMARY KEY, acquired_at REAL, expires_at REAL);
CREATE TABLE session_admissions (target_session_id TEXT, status TEXT);
INSERT INTO sessions (id, source, chat_id, title, message_count, started_at, last_activity_at, pinned) VALUES
 ('${A}', 'portal', 'chat-${A}', 'stock check', 2, ${NOW - 900}, ${NOW - 60}, 0),
 ('${B}', 'portal', 'chat-${B}', 'picking review', 2, ${NOW - 800}, ${NOW - 400}, 1),
 ('${C}', 'portal', 'chat-${C}', 'tax forms', 2, ${NOW - 700}, ${NOW - 3000}, 0);
INSERT INTO messages (session_id, role, content, timestamp) VALUES
 ('${A}', 'user', 'check the stock', ${NOW - 900}), ('${A}', 'assistant', 'done, see https://github.com/acme/widgets/pull/7', ${NOW - 60}),
 ('${B}', 'user', 'review picking', ${NOW - 800}), ('${B}', 'assistant', 'looks fine', ${NOW - 400}),
 ('${C}', 'user', 'file taxes', ${NOW - 700}), ('${C}', 'assistant', 'filed. preview at https://tax.example.test/x', ${NOW - 3000});
INSERT INTO session_turn_leases VALUES ('${A}', ${NOW - 10}, ${NOW + 600});`;
  return [{
    name: "groups: overview, list, broadcast and archive-idle from state.db",
    hub: { ...SESSIONS, status: { [A]: "working" } },
    inspector: true,
    state_sql: sql,
    steps: both([
      post("/api/groups", { name: "Ops", lead_session: A }),
      post(`/api/sessions/${B}/group`, { group: "Ops" }),
      post(`/api/sessions/${C}/group`, { group: "Ops" }),
      getP("/api/groups"),
      getP("/api/groups/Ops"),
      post("/api/groups/Ops/broadcast", { text: "status?", dry_run: true }),
      post("/api/groups/Ops/archive-idle", { dry_run: true }),
    ]),
  }];
}

/** Spawn, broadcast and archive-idle without an inspector, live and dry. */
function actionCases(): Case[] {
  const hub: HubState = { ...SESSIONS, status: { [B]: "needs you" }, running: [A], fail_send: { [C]: "This chat isn't a portal thread, so it can't take new messages here" } };
  const steps: Step[] = [
    post("/api/groups", { name: "Ops", goal: "keep stock right", lead_session: D }),
    post("/api/groups", { name: "Bare" }),
    post(`/api/sessions/${A}/group`, { group: "Ops" }),
    post(`/api/sessions/${B}/group`, { group: "Ops" }),
    post(`/api/sessions/${C}/group`, { group: "Ops" }),
    post(`/api/sessions/${D}/group`, { group: "Ops" }),
    post("/api/groups/Ops/spawn", { text: "  count bins  ", title: "  bins ", dry_run: true }),
    post("/api/groups/Ops/spawn", { text: "count bins", inherit_goal: false, dry_run: 1 }),
    post("/api/groups/Bare/spawn", { text: "count bins", dry_run: true }),
    post("/api/groups/Ops/spawn", { text: "count bins", title: "t".repeat(250), from: A }),
    post("/api/groups/Ops/spawn", { text: "   " }),
    post("/api/groups/Ops/spawn", { text: "x", inherit_goal: 0 }),
    post("/api/groups/Ops/broadcast", { text: "status?" }),
    post("/api/groups/Ops/broadcast", { text: "status?", scope: "needs_you" }),
    post("/api/groups/Ops/broadcast", { text: "status?", scope: "working", dry_run: true }),
    post("/api/groups/Ops/broadcast", { text: "status?", sessions: [C, A, "x"], from: B }),
    post("/api/groups/Ops/broadcast", { text: "status?", sessions: "nope" }),
    post("/api/groups/Ops/broadcast", { text: "status?", scope: "everyone" }),
    post("/api/groups/Ops/broadcast", { text: "" }),
    post("/api/groups/Ops/archive-idle", { dry_run: true }),
    post("/api/groups/Ops/archive-idle", { sessions: [A, D] }),
    post("/api/groups/Ops/archive-idle"),
    post("/api/groups/Ops/archive-idle", { sessions: 3 }),
    post("/api/groups/nope/archive-idle", {}),
    { hub: { fail_send: { [A]: "offline" } } },
    post("/api/groups/Ops/broadcast", { text: "again", sessions: [A, B] }),
    { hub: { create_chat: false } },
    post("/api/groups/Ops/spawn", { text: "lost" }),
    { hub: { fail_create: "Nothing to send" } },
    post("/api/groups/Ops/spawn", { text: "fails" }),
    { hub: { connected: false } },
    post("/api/groups/Ops/spawn", { text: "count bins" }),
    post("/api/groups/Ops/spawn", { text: "count bins", dry_run: true }),
    post("/api/groups/Ops/broadcast", { text: "hi" }),
    post("/api/groups/Ops/archive-idle", {}),
  ];
  return [
    { name: "groups: spawn, broadcast, archive-idle (app)", hub, steps },
    { name: "groups: spawn, broadcast, archive-idle (loopback)", hub, steps: steps.map((s) => ("hub" in s ? s : { ...s, path: s.path.replace(/^\/api/, ""), app: "local" } as Step)) },
    { name: "groups: read-only portal answers dry runs", hub, read_only: true, steps: steps.slice(0, 8).concat([post("/api/groups/Ops/spawn", { text: "x" }), post("/api/groups/Ops/broadcast", { text: "x" }), post("/api/groups/Ops/archive-idle", {})]) },
  ];
}

/** The loopback session routes: start, read, send, stop, hand off, PR links. */
function sessionCases(): Case[] {
  const tool = (name: string, result: unknown) => ({ role: "tool", name, context: `ctx ${name}`, result });
  const opened = {
    [A]: {
      session: A, source: "portal", title: "stock check", running: true, status: "working", requests: [{ id: "r", method: "approval", params: {}, answerable: true }],
      gateway: false, last_active: 1764600000.5, queued: [],
      messages: [
        { role: "user", text: "first" }, tool("terminal", "x".repeat(700)), { role: "assistant", text: "   " },
        { role: "assistant", text: "second" }, tool("browser", null), { role: "user", text: "third" }, { role: "assistant", text: "fourth" },
        tool("patch", ["a", "b"]), { role: "user", text: "fifth" }, { role: "system", text: "skip" },
      ],
    },
    [B]: { session: B, title: null, messages: [] },
  };
  const hub: HubState = { ...SESSIONS, opened };
  return [{
    name: "loopback: sessions",
    hub,
    steps: [
      post("/profiles/default/presets", { action: "create", name: "Daily coding", pick: { provider: "fast", model: "tiny" }, instructions: "Verify first" }),
      post("/profiles/default/presets", { action: "edit", preset: "daily coding", pick: { effort: "high" } }),
      getP("/profiles/default/presets"), getP("/profiles/work/presets"),
      post("/sessions", { text: "other profile", preset: "Daily coding", profile: "work" }),
      post("/sessions", { text: "do the thing", preset: "Daily coding", title: "thing", cwd: "/tmp/x", yolo: 1, archived: true, from: B }),
      post("/groups", { name: "Project" }), post("/groups/Project/spawn", { text: "start", preset: "daily coding" }),
      post("/profiles/default/presets", { action: "remove", preset: "Daily coding" }),
      post("/sessions", { text: "removed", preset: "Daily coding" }),
      post("/sessions", { text: "plain" }),
      post("/sessions", { text: "  " }),
      post("/sessions", { title: "no text" }),
      post("/sessions", "[1]"),
      post("/sessions", "{bad"),
      getP(`/sessions/${A}`),
      getP(`/sessions/${A}?last=2&tools=2`),
      getP(`/sessions/${A}?last=0&tools=99`),
      getP(`/sessions/${A}?last=100&tools=1`),
      getP(`/sessions/${A}?last=50&tools=50`),
      getP(`/sessions/${A}?last=x`),
      getP(`/sessions/${A}?tools=-3`),
      getP(`/sessions/${B}?tools=1`),
      getP("/sessions/20261202_unknown"),
      getP("/sessions/bad%20id"),
      post(`/sessions/${A}/messages`, { text: "hello", from: B }),
      post(`/sessions/${A}/messages`, { text: "" }),
      post(`/sessions/${C}/messages`, { text: "hello" }),
      post(`/sessions/${A}/stop`),
      post(`/sessions/${A}/handoff`),
      post("/sessions/bad%20id/stop"),
      post(`/sessions/${A}/prs`, { pr: "acme/widgets#7", title: "  Fix it ", branch: "fix", state: "MERGED" }),
      post(`/sessions/${A}/prs`, { url: "https://github.com/acme/widgets/pull/8" }),
      post(`/sessions/${A}/prs`, { repo: "acme/widgets", number: "9", state: "weird" }),
      post(`/sessions/${A}/prs`, { repo: "acme/widgets", number: true }),
      post(`/sessions/${A}/prs`, { repo: "bad", number: 1 }),
      post(`/sessions/${A}/prs`, {}),
      post(`/sessions/${A}/prs`, "\"acme/widgets#10\""),
      getP(`/sessions/${A}/prs`),
      { method: "DELETE", path: `/sessions/${A}/prs/acme/widgets/7` } as Step,
      { method: "DELETE", path: `/sessions/${A}/prs/acme/widgets/7` } as Step,
      { method: "DELETE", path: `/sessions/${A}/prs/acme/widgets/zero` } as Step,
      getP(`/sessions/${A}/prs`),
      { hub: { fail_adopt: "That chat is already in the portal" } },
      post(`/sessions/${B}/handoff`),
      { hub: { connected: false } },
      post("/sessions", { text: "offline" }),
      post(`/sessions/${A}/messages`, { text: "hi" }),
      post(`/sessions/${A}/stop`),
      post(`/sessions/${A}/handoff`),
      getP(`/sessions/${A}?last=1`),
    ].map((s) => ("hub" in s ? s : { ...s, app: "local" } as Step)),
  }];
}

export function cases(): Case[] {
  return [...storeCases(), ...statusCases(), ...inspectorCases(), ...actionCases(), ...sessionCases()];
}
