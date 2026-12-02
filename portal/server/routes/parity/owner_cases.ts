/** Cases for the owner routes: a scripted hub and link (answers per method) and the requests sent. */
type Answer = unknown | { raise: "value" | "offline" | "crash"; message?: string };
export type OwnerCase = {
  name: string;
  connected?: boolean;
  /** The link's backend picker; false is a hub.backend without backend_state. */
  backends?: boolean;
  prs?: boolean;
  inspector?: boolean;
  environments?: boolean;
  machineLoad?: boolean;
  /** Portal.ops: null where the server has no machine panel, else whether a job runs. */
  ops?: { running: boolean } | null;
  /** portal.db meta rows written before the first request. */
  meta?: Record<string, unknown>;
  answers?: Record<string, Answer>;
  requests: { method: string; path: string; body?: string; signed_in?: boolean; origin?: string | null }[];
};

const post = (path: string, body?: string) => ({ method: "POST", path, body });
const get = (path: string) => ({ method: "GET", path });
const out = (step: { method: string; path: string; body?: string }) => ({ ...step, signed_in: false });
const state = { active: "python", backends: [{ id: "python", connected: true, hermes: "0.22.2" }, { id: "bun", connected: false }] };
const profiles = { profile: "default", profiles: ["default", "work"] };
const work = (rows: unknown[]) => ({ instance: "inst-1", rolling: false, work: rows });
const row = (turn: string, session: string) => ({ turn, session, title: `chat ${session}` });

export const ownerCases: OwnerCase[] = [
  {
    name: "who am I: signed in and out, every flag",
    backends: true, prs: true, environments: true, machineLoad: true,
    meta: { name: "Quill" },
    answers: { backend_state: state },
    requests: [get("/api/me"), out(get("/api/me")), { ...get("/api/me"), origin: null }],
  },
  { name: "who am I: one backend, nothing optional, offline", connected: false, requests: [get("/api/me"), out(get("/api/me"))] },
  { name: "who am I: a name that isn't text", meta: { name: ["odd", 1] }, requests: [get("/api/me")] },
  {
    name: "backend picker: read and switch",
    backends: true, inspector: true, prs: true,
    answers: { backend_state: state, set_active_backend: { ...state, active: "bun" } },
    requests: [get("/api/backend"), post("/api/backend", '{"backend": "bun"}'), post("/api/backend", '{"backend": "python"}'), post("/api/backend", "{}"), post("/api/backend", '{"backend": 0}'), post("/api/backend", '{"backend": ["bun"]}'),
      out(get("/api/backend")), out(post("/api/backend", "{}")), { ...post("/api/backend", "{}"), origin: "https://elsewhere.example.test" }],
  },
  { name: "backend picker: bad bodies", backends: true, answers: { set_active_backend: state }, requests: [post("/api/backend", "[]"), post("/api/backend", "{"), post("/api/backend", ""), post("/api/backend", '"bun"')] },
  {
    name: "backend picker: the link refuses",
    backends: true, inspector: true,
    answers: { set_active_backend: { raise: "value", message: "bun isn't connected" } },
    requests: [post("/api/backend", '{"backend": "bun"}')],
  },
  { name: "backend picker: a portal with one backend is a 404", requests: [get("/api/backend"), post("/api/backend", '{"backend": "bun"}'), out(get("/api/backend"))] },
  {
    name: "profile switch: shown, then every reader reset",
    answers: { use_profile: { profile: "work", profiles: ["default", "work"] } },
    requests: [post("/api/profile", '{"profile": "work"}'), post("/api/profile", "{}"), post("/api/profile", '{"profile": 5}'), out(post("/api/profile", "{}")), { ...post("/api/profile", "{}"), origin: null }],
  },
  { name: "profile switch: refused names are a 400", answers: { use_profile: { raise: "value", message: "That profile isn't served by this gateway" } }, requests: [post("/api/profile", '{"profile": "nope"}')] },
  { name: "profile switch: offline", connected: false, answers: { use_profile: { raise: "offline" } }, requests: [post("/api/profile", '{"profile": "work"}')] },
  { name: "profile switch: bad bodies", answers: { use_profile: profiles }, requests: [post("/api/profile", "[]"), post("/api/profile", "{"), post("/api/profile", '{"profile": null}')] },
  { name: "profile switch: an answer with no profile", answers: { use_profile: { profiles: [] } }, requests: [post("/api/profile", '{"profile": "x"}')] },
  { name: "profile switch: the agent breaking is a 500", answers: { use_profile: { raise: "crash" } }, requests: [post("/api/profile", '{"profile": "x"}')] },
  {
    name: "restart panel: no machine panel and no rolling restart",
    ops: null, answers: { restart_work: work([]) },
    requests: [get("/api/gateway/restart"), post("/api/gateway/restart", '{"action": "start"}'), out(get("/api/gateway/restart"))],
  },
  { name: "restart panel: offline with no machine panel", ops: null, connected: false, requests: [get("/api/gateway/restart")] },
  {
    name: "restart panel: wait, pause one, pause all, cancel refused",
    ops: { running: false },
    answers: { restart_work: work([row("t1", "s1"), row("t2", "s2"), { session: "s3" }]), restart_thread: "Pause requested" },
    requests: [get("/api/gateway/restart"), post("/api/gateway/restart", '{"action": "start"}'), post("/api/gateway/restart", '{"action": "pause", "turn": "t1"}'),
      post("/api/gateway/restart", '{"action": "pause", "turn": "t9"}'), post("/api/gateway/restart", '{"action": "pause-all"}'), post("/api/gateway/restart", '{"action": "cancel"}'), get("/api/gateway/restart")],
  },
  {
    name: "restart panel: start then cancel; bad actions and bodies",
    ops: { running: false }, answers: { restart_work: work([]) },
    requests: [post("/api/gateway/restart", '{"action": "start"}'), post("/api/gateway/restart", '{"action": "cancel"}'), post("/api/gateway/restart", '{"action": "cancel"}'),
      post("/api/gateway/restart", '{"action": "explode"}'), post("/api/gateway/restart", "[]"), post("/api/gateway/restart", "{"), post("/api/gateway/restart", "null"), post("/api/gateway/restart", '"start"'), post("/api/gateway/restart", "{}")],
  },
  { name: "restart panel: another job running", ops: { running: true }, answers: { restart_work: work([]) }, requests: [post("/api/gateway/restart", '{"action": "start"}')] },
  { name: "restart panel: offline with a machine panel", ops: { running: false }, connected: false, requests: [get("/api/gateway/restart"), post("/api/gateway/restart", '{"action": "start"}')] },
  {
    name: "restart panel: a saved plan is shown as it is",
    ops: { running: false }, meta: { gateway_restart_plan: { phase: "failed", threads: {}, error: "boom", started: 1.5 } }, answers: { restart_work: work([row("t1", "s1")]) },
    requests: [get("/api/gateway/restart"), post("/api/gateway/restart", '{"action": "start"}')],
  },
  { name: "restart panel: a saved plan that isn't a dict", ops: { running: false }, meta: { gateway_restart_plan: ["odd"] }, answers: { restart_work: work([]) }, requests: [get("/api/gateway/restart")] },
  {
    name: "restart panel: a rolling restart hands off",
    ops: null, answers: { restart_work: { ...work([]), rolling: true }, gateway_handoff: { raise: "offline" } },
    requests: [get("/api/gateway/restart"), post("/api/gateway/restart", '{"action": "start"}')],
  },
  { name: "restart panel: the agent breaking is a 500", ops: { running: false }, answers: { restart_work: { raise: "crash" } }, requests: [get("/api/gateway/restart")] },
  { name: "restart panel: work that isn't a dict", ops: null, answers: { restart_work: ["x"] }, requests: [get("/api/gateway/restart")] },
];
