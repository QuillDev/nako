/** Cases for the chat edit routes: a scripted hub (answers per method) and the requests sent. */
type Answer = unknown | { raise: "value" | "offline" | "crash"; message?: string };
export type WritesCase = {
  name: string;
  connected?: boolean;
  running?: string[];
  prs?: boolean;
  answers?: Record<string, Answer>;
  requests: { method: string; path: string; body?: string; signed_in?: boolean; origin?: string | null }[];
};

const S = "20261202_010101_aaaaaa";
const at = (tail: string) => `/api/sessions/${S}${tail}`;
const post = (path: string, body?: string) => ({ method: "POST", path, body });
const get = (path: string) => ({ method: "GET", path });
const model = { provider: "big", model: "large", effort: "high", speed: 1.0, overridden: true, providers: [] };

export const writesCases: WritesCase[] = [
  {
    name: "chat model: read, change, refusals",
    answers: { sessionModel: model, setSessionModel: { ...model, effort: "low" } },
    requests: [get(at("/model")), post(at("/model"), '{"effort": "low", "n": 2.0}'), post(at("/model"), "[1]"), post(at("/model"), "{"), get("/api/sessions/bad%20id/model"), { ...get(at("/model")), signed_in: false }, { ...post(at("/model"), "{}"), origin: "https://elsewhere.example.test" }],
  },
  { name: "chat model: unknown chat is a plain 404", answers: { sessionModel: { raise: "value", message: "No chat with that id" } }, requests: [get(at("/model")), post(at("/model"), "{}")] },
  { name: "chat model: busy chat is a 409", running: [S], answers: { sessionModel: model }, requests: [post(at("/model"), '{"effort": "low"}')] },
  { name: "chat model: a refused change is a 400 with its message", answers: { sessionModel: model, setSessionModel: { raise: "value", message: "Unknown effort" } }, requests: [post(at("/model"), '{"effort": "huge"}')] },
  { name: "chat model: the agent breaking is a 500", answers: { sessionModel: { raise: "crash" } }, requests: [get(at("/model"))] },
  {
    name: "offline: every edit is a 503, after the id check",
    connected: false,
    requests: [get(at("/model")), post(at("/stop")), post(at("/command"), '{"text": "/x"}'), get(at("/processes")), post(at("/archive"), "{}"), post(at("/pin"), "{}"), post(at("/title"), '{"title": "x"}'),
      get(at("/votes")), post(at("/votes"), '{"row_id": 1, "vote": 1}'), post("/api/requests/req-1", '{"result": {"choice": "once"}}'), post("/api/requests/req-1", "[]"), post("/api/sessions/bad%20id/stop")],
  },
  {
    name: "processes and their logs",
    answers: { processes: [{ id: "proc_1", running: true, label: "bun test" }], processLog: { lines: ["a", "b"], running: false } },
    requests: [get(at("/processes")), get(at("/processes/proc_0a1/log")), get(at("/processes/proc_XYZ/log")), get(at(`/processes/proc_${"a".repeat(33)}/log`)), get(at("/processes/proc_/log"))],
  },
  { name: "a process log that's gone is a plain 404", answers: { processLog: null }, requests: [get(at("/processes/proc_1/log"))] },
  {
    name: "stop and /command",
    answers: { interrupt: { ok: true }, command: { output: null, sent: true } },
    requests: [post(at("/stop")), post(at("/stop"), "not json"), post(at("/command"), '{"text": "/compact"}'), post(at("/command"), '{"text": 5}'), post(at("/command"), "{}"), post(at("/command"), '"text"'), post(at("/command"), "")],
  },
  { name: "a /command the hub refuses", answers: { command: { raise: "value", message: "This chat isn't a portal thread, so it can't take new messages here" } }, requests: [post(at("/command"), '{"text": "/x"}')] },
  {
    name: "archive and pin read their flag as Python's bool()",
    answers: { archive: { ok: true }, pin: null },
    requests: [post(at("/archive"), "{}"), post(at("/archive"), '{"archived": false}'), post(at("/archive"), '{"archived": 0}'), post(at("/archive"), '{"archived": "no"}'), post(at("/archive"), '{"archived": []}'), post(at("/archive"), "[]"),
      post(at("/pin"), "{}"), post(at("/pin"), '{"pinned": null}'), post(at("/pin"), '{"pinned": 0.0}'), post(at("/pin"), '{"pinned": {"a": 1}}')],
  },
  {
    name: "titles: trimmed, cut at 200, and refused when empty",
    answers: { rename: { ok: true } },
    requests: [post(at("/title"), '{"title": "  new name \\n"}'), post(at("/title"), `{"title": "${"é".repeat(250)}"}`), post(at("/title"), '{"title": 12}'), post(at("/title"), '{"title": ["a"]}'),
      post(at("/title"), '{"title": "   "}'), post(at("/title"), '{"title": null}'), post(at("/title"), "{}"), post(at("/title"), '{"title": "\\u00a0x\\u3000"}'), post(at("/title"), '{"title": "😀".repeat(1)}')],
  },
  { name: "a rename of a chat from elsewhere", answers: { rename: { raise: "value", message: "This chat isn't a portal thread, so it can only be read here" } }, requests: [post(at("/title"), '{"title": "x"}')] },
  {
    name: "votes: the chat's thumbs and setting one",
    answers: { chat_votes: { "3": 1, "7": -1 }, set_vote: null },
    requests: [get(at("/votes")), post(at("/votes"), '{"row_id": 3, "vote": 1}'), post(at("/votes"), '{"row_id": 3, "vote": 0}'), post(at("/votes"), '{"row_id": 3, "vote": -1.0}'), post(at("/votes"), '{"row_id": 3, "vote": true}'),
      post(at("/votes"), '{"row_id": true, "vote": 1}'), post(at("/votes"), '{"row_id": 3.0, "vote": 1}'), post(at("/votes"), '{"row_id": "3", "vote": 1}'), post(at("/votes"), '{"row_id": 3, "vote": 2}'), post(at("/votes"), '{"row_id": 3}'),
      post(at("/votes"), '{"row_id": 123456789012345678901234567890, "vote": 1}'), post(at("/votes"), "[]"), get("/api/sessions/bad%20id/votes")],
  },
  { name: "votes: an agent that keeps none refuses", answers: { chat_votes: { raise: "value", message: "no such call: chat_votes" } }, requests: [get(at("/votes"))] },
  {
    name: "a chat's PRs",
    answers: { forSession: [{ key: "o/r#1", title: "x" }] },
    requests: [get(at("/prs")), get(at("/prs?refresh=1")), get(at("/prs?refresh=true")), get(at("/prs?refresh=yes")), get(at("/prs?refresh=TRUE")), get("/api/sessions/bad%20id/prs"), { ...get(at("/prs")), signed_in: false }],
  },
  { name: "PR tracking off is a 404 before the id check", prs: false, requests: [get(at("/prs")), get("/api/sessions/bad%20id/prs")] },
  {
    name: "answering a request",
    answers: { answer: { ok: true } },
    requests: [post("/api/requests/req-1", '{"result": {"choice": "once"}}'), post("/api/requests/req-1", "{}"), post("/api/requests/req-1", '{"result": null}'), post("/api/requests/req-1", '{"result": []}'),
      post("/api/requests/odd%20id", '{"result": {"value": "s"}}'), post("/api/requests/req-1", "[]"), post("/api/requests/req-1", "{"), { ...post("/api/requests/req-1", "{}"), signed_in: false }, { ...post("/api/requests/req-1", "{}"), origin: null }],
  },
  { name: "an answer the hub refuses", answers: { answer: { raise: "value", message: "That request is no longer open" } }, requests: [post("/api/requests/gone", '{"result": {"choice": "once"}}')] },
];
