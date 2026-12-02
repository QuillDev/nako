/** The overview parity cases, shared by both sides: cases(root) builds them, the test writes them to
 * one JSON file, and driver.py (the real Python) and run.ts (the port) each read that same file. */
import type { Call, Case } from "./run.ts";

const c = (fn: string, ...args: unknown[]): Call => ({ fn, args });
const kw = (fn: string, kwargs: Record<string, unknown>, ...args: unknown[]): Call => ({ fn, args, kwargs });

const EMOJI = "😀", FAMILY = "👨‍👩‍👧", COMBINING = "e\u0301";
const TRAPS = ["\x1c", "\x85", "\xa0", "\u2028", "\u3000", "\ufeff", "İ", "ı", "ſ", "K", "٣", "²", EMOJI, FAMILY, COMBINING, "\0", "\r\n", "\t"];

function urlCases(): Call[] {
  const origins = ["", "https://portal.example.test", "https://a.b.example.test:8443/x", "https://example.test", "http://localhost:3000",
    "https://PORTAL.Example.TEST", "not a url", "https://[::1]:80", "https://a[b", "https://x.y.z.example.test", "https://İ.example.test", "https://a..b",
    "https://user@host.sub.example.test", "https://h:abc"];
  const nonText = [null, 0, 1, true, [], ["x"], {}];
  const hosts = [["preview.example.test"], [], ["example.test", "preview.example.test"]];
  const texts = [
    "", "see https://demo.preview.example.test and https://demo.preview.example.test/two.",
    "local http://localhost:5173/app and http://127.0.0.1:8080 and http://localhost/x and http://dev.localhost/ok",
    "https://github.com/x/y/pull/1 https://api.github.com/foo https://notgithub.com.preview.example.test/p",
    "https://a.preview.example.test/abcdefghijklmnopqrstuvwxyz0123 https://a.preview.example.test/abcdefghijklmnopqrstuvw",
    "https://b.preview.example.test:9000/p! https://b.preview.example.test:9001/q?, https://b.preview.example.test:9000/r*_",
    "bad https://c.preview.example.test:abc/ https://c.preview.example.test:99999 https://[::1]:3000 http://[::1]x",
    "brackets http://[1.2.3.4]/ http://a[b.preview.example.test http://[vz]/ http://\uff0fx.preview.example.test/",
    "upper HTTPS://UP.PREVIEW.EXAMPLE.TEST/Path http://Localhost:4000",
    `unicode https://${EMOJI}.preview.example.test https://İ.preview.example.test https://K.preview.example.test`,
    "own https://portal.preview.example.test/x and https://other.preview.example.test",
    Array.from({ length: 12 }, (_, i) => `https://h${i}.preview.example.test`).join(" "),
    "https://x.preview.example.test:0 https://x.preview.example.test:00080 https://x.preview.example.test:٣",
    "https://u:p@w.preview.example.test:7000/a;b?c#d https://w.preview.example.test#frag",
    "https://preview.example.test/ (just the domain) https://.preview.example.test",
  ];
  const prTexts = [
    "", "https://github.com/acme/app/pull/12 and again https://github.com/acme/app/pull/12 then https://github.com/acme/app/pull/3",
    "https://github.com/a.b/c-d_e/pull/007 https://github.com/x/y/pull/٣٤ https://github.com/x/y/pulls/1 http://github.com/x/y/pull/1",
    `https://github.com/é/ü/pull/1 https://github.com/${EMOJI}/x/pull/1 https://github.com/x/y/pull/99999999999999999999`,
  ];
  return [
    ...origins.map((o) => c("preview_hosts_for", o)), ...nonText.map((o) => c("preview_hosts_for", o)),
    ...prTexts.map((t) => c("pull_requests", t)), ...nonText.map((t) => c("pull_requests", t)),
    ...texts.flatMap((t) => hosts.map((h) => c("preview_links", t, h))),
    c("preview_links", texts[10], ["preview.example.test"], ["portal.preview.example.test"]),
    c("preview_links", texts[10], ["preview.example.test"], "portal.preview.example.test"),
    c("preview_links", texts[1], "preview.example.test"), c("preview_links", texts[1], [1]), c("preview_links", texts[1], null),
    ...nonText.map((t) => c("preview_links", t, ["preview.example.test"])),
  ];
}

const tc = (...calls: unknown[]) => JSON.stringify(calls);
const call = (args: unknown, name = "terminal", id = "c1") => ({ id, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

function toolPlaceCases(): Call[] {
  const commands = [
    "cd /srv/app && make", "cd '/srv/my app' && ls", 'cd "/srv/q app";ls', "cd relative/dir", "  cd /x|y", "cd /a; cd /b",
    "git -C /repo status && git -C '/other repo' log", "git worktree add -b feat/x /wt/x origin/main", "git worktree add /wt/plain",
    "git -C /repo worktree add -B b2 --detach -f /wt/two", "git checkout -b fix/one && git switch -c fix/two && git checkout -B three",
    "git push -u origin feat/x && git push --set-upstream origin HEAD:feat/y", "git push origin main", "legit -C /nope", "git  -C\t/tab",
    `cd /ü/${EMOJI} && git checkout -b ${EMOJI}`, "cd\u3000/wide", "git\x85-C /next-line", "cd '/unclosed", "git worktree add -b only",
  ];
  const shapes: unknown[] = [
    null, "", "[]", "{}", "not json", "null", "5", '"x"', "[null]", "[5]", "[[]]", tc({ function: null }), tc({ function: { arguments: "" } }),
    tc({ function: { arguments: "[1]" } }), tc({ function: { arguments: "nope" } }), tc(call({ workdir: "/w", cwd: "/c", command: 5 })),
    tc(call({ workdir: "rel", cwd: 7 })), tc(call({ command: "" })), tc(call({ command: null, cwd: "/only" })),
    tc(call({ command: commands[0] }), call("bad"), call({ command: commands[6] })), tc({ function: { arguments: 5 } }),
    [call({ command: "cd /list" })], [], tc({ id: 1 }), "[1, 2", tc({ function: "str" }), tc("call"),
  ];
  return [...commands.map((cmd) => c("tool_places", tc(call({ command: cmd })))), ...shapes.map((s) => c("tool_places", s))];
}

function snippetCases(): Call[] {
  const long = "word ".repeat(50);
  const texts = [
    "", "Ready.", "## Done\n\n**Bold** and __under__ and `code` and ```fence```\n# h1\n#nospace",
    "Opened https://github.com/example/portal/pull/99 and https://demo.preview.example.test ready to merge?\n<signoff>all green</signoff>",
    "line one\nMEDIA:/tmp/a.png\n  MEDIA: /tmp/b.png\nline two", '[From another thread, not typed by the user: "T" (session s-1)]\n\nbody here',
    long, "x".repeat(170), `${"a".repeat(158)} b c`, `${"a".repeat(159)} bc`, `${EMOJI.repeat(161)}`, `${"é ".repeat(90)}`,
    "a\u2028b\x1cc\x85d\re", "   \n\t\n  ", "<signoff>only</signoff>", "<SIGNOFF>x</SignOff> kept", "\u3000spaced\u3000out\u3000",
    `${"z".repeat(159)}${FAMILY}tail`, "**", "`x` `y`", "https://only.example.test/link",
    ...TRAPS.map((t) => `before${t}after ${t} ${"m".repeat(150)}`),
  ];
  return [
    ...texts.map((t) => c("clean_snippet", t)), ...texts.slice(0, 12).flatMap((t) => [c("clean_snippet", t, 10), c("clean_snippet", t, 1), kw("clean_snippet", { limit: 0 }, t)]),
    c("clean_snippet", null), c("clean_snippet", 0), c("clean_snippet", 5), c("clean_snippet", ["x"]), c("clean_snippet", {}),
  ];
}

const NOW = 1_800_000_000;
function classifyCases(): Call[] {
  const base = { archived: false, busy: false, queued: false, paused: false, activity_at: NOW - 10, now: NOW, last_role: null, last_at: null, last_text: "", open_tool: null };
  const k = (over: Record<string, unknown>) => kw("classify_thread", { ...base, ...over });
  const edges = (name: string, limit: number, make: (age: number) => Record<string, unknown>) => [limit - 1, limit, limit + 1].map((d) => k({ ...make(d), _edge: undefined })).map((x) => ({ ...x, name }));
  const out: Call[] = [
    k({}), k({ has_request: true, paused: true, busy: true }), k({ paused: true, busy: true }), k({ paused: 1 }), k({ has_request: "x" }),
    k({ busy: true }), k({ hub_status: "working" }), k({ hub_status: "needs you" }), k({ hub_status: "needs_you" }),
    k({ busy: true, open_tool: ["gh pr checks 12 --watch", NOW] }), k({ busy: true, open_tool: ["GH  RUN watch 5", NOW - 99999] }),
    k({ busy: true, open_tool: ["bun x wait-for-ci", NOW] }), k({ busy: true, open_tool: ["gh run list", NOW] }), k({ busy: true, open_tool: ["gh run view 1", NOW] }),
    k({ busy: true, open_tool: ["check --watch", NOW] }), k({ busy: true, open_tool: ["checks  --WATCH", NOW] }), k({ busy: true, open_tool: ["until ok; do sleep 1; done && thegh", NOW] }),
    k({ busy: true, open_tool: ["until x; do gh pr view; done", NOW] }), k({ busy: true, open_tool: ["sleep 9", NOW - 99999] }), k({ busy: true, open_tool: ["sleep 10", NOW] }),
    k({ busy: true, open_tool: ["sleep ٣٣", NOW] }), k({ busy: true, open_tool: ["wait_for-ci", NOW] }), k({ busy: true, open_tool: ["", NOW - 99999] }),
    k({ busy: true, open_tool: [null, NOW] }), k({ busy: true, open_tool: [5, NOW] }), k({ busy: true, open_tool: ["ls", "x"] }), k({ busy: true, open_tool: ["ls"] }),
    k({ busy: true, open_tool: [] }), k({ busy: true, open_tool: "ab" }),
    ...edges("tool", 1800, (d) => ({ busy: true, open_tool: ["make", NOW - d] })),
    ...edges("silent", 600, (d) => ({ busy: true, activity_at: NOW - d })),
    ...edges("silent-hub", 600, (d) => ({ hub_status: "working", busy: false, activity_at: NOW - d })),
    ...edges("silent-busy-hub", 600, (d) => ({ hub_status: "working", busy: true, activity_at: NOW - d })),
    k({ busy: true, activity_at: 0 }), k({ busy: true, activity_at: null }), k({ busy: true, activity_at: "x" }),
    k({ queued: true }), k({ queued: true, explicit_state: "done" }),
    ...["needs_you", "working", "waiting", "idle", "done", "bogus", "", null, 5].map((s) => k({ explicit_state: s, archived: true })),
    k({ explicit_state: ["done"] }), k({ archived: true }), k({ archived: true, last_role: "user", last_at: NOW - 1000 }),
    ...edges("dropped-after", 300, (d) => ({ last_role: "user", last_at: NOW - d })),
    ...edges("dropped-until", 172800, (d) => ({ last_role: "user", last_at: NOW - d })),
    k({ last_role: "user", last_at: 0 }), k({ last_role: "user", last_at: "x" }), k({ last_role: "user", last_at: NOW + 1000 }),
    k({ last_role: "user", last_at: NOW - 1000, hub_status: "needs you" }),
  ];
  const replies = [
    "ready to merge?", "ready to merge?\n<signoff>all green</signoff>", "ready?`", "ready?**", "ready?_ ", "ready?)\n", "ready? ", "ready?\t", "ready?.",
    "done.", "", "?", "**ok?**", "ok?\n\n<signoff>a?</signoff>\n", "<signoff>q?</signoff>", "sure？", "waiting on CI now.", "Waiting for the checks.",
    "CI is running", "ci is pending?", "once ci goes green I'll merge?", "checks are pending", "when ci is green", "when ci passes", "watching ci",
    "waiting for review", "waiting on the build", "waiting for ci2", "xwaiting on ci", "we're waiting  on ci", "WAITİNG ON Cİ",
    `waiting on ci${" filler".repeat(100)}`, `waiting on ci${"x".repeat(586)}`, `waiting on ci${"x".repeat(587)}`, `waiting on ci${"x".repeat(588)}`,
    `waiting on ci${EMOJI.repeat(587)}`, `waiting on ci${EMOJI.repeat(588)}`, "ok?\u3000", "ok?\u2028",
  ];
  out.push(...replies.map((t) => k({ last_role: "assistant", last_text: t })), ...replies.slice(0, 3).map((t) => k({ last_role: "assistant", last_text: t, hub_status: "needs you" })));
  out.push(k({ last_role: "assistant", last_text: null }), k({ last_role: "assistant", last_text: 5 }), k({ last_role: "assistant", last_text: ["x"] }));
  out.push(k({ now: "x", busy: true, open_tool: ["ls", NOW] }), k({ now: null, last_role: "user", last_at: 5 }), k({ busy: true, open_tool: ["ls", null] }));
  return out.map((x) => ({ fn: x.fn, args: x.args, kwargs: Object.fromEntries(Object.entries(x.kwargs!).filter(([, v]) => v !== undefined)) }));
}

function backgroundCases(): Call[] {
  const titles = ["Review", "PR 99: read-only review", "re-review", "reviewer", "preview", "a review", "x·review", "x:review", "x|review", "x/review", "x-review",
    "x_review", "REVIEW!", "Revİew", "review2", "reviewé", "", null, 5, "review\u3000"];
  const parent = { id: "s", title: "t" };
  return [
    ...titles.flatMap((t) => [kw("is_background_thread", { archived: false, title: t, parent, chat_id: "c" }), kw("is_background_thread", { archived: false, title: t, parent: null, chat_id: "c" })]),
    kw("is_background_thread", { archived: true, title: 5, parent: null, chat_id: null }), kw("is_background_thread", { archived: 0, title: "x", parent: null, chat_id: "inbox" }),
    kw("is_background_thread", { archived: false, title: "review", parent: {}, chat_id: "c" }), kw("is_background_thread", { archived: false, title: "x", parent: null, chat_id: "Inbox" }),
  ];
}

function tailCases(): Call[] {
  const asst = (content: unknown, calls: unknown = null, at: unknown = 10) => ["assistant", content, calls, null, at];
  const user = (content: unknown, at: unknown = 9) => ["user", content, null, null, at];
  const tool = (id: unknown, at: unknown = 11) => ["tool", "out", null, id, at];
  const open = tc(call({ command: "gh pr checks --watch" }, "terminal", "c1"), call({}, "read_file", "c2"));
  const tails: unknown[][] = [
    [], [user("hi")], [asst("hello?")], [asst("", open)], [tool("c2"), asst("", open)], [tool("c1"), tool("c2"), asst("", open)],
    [asst("", tc({ call_id: "c9", function: { name: "x" } }))], [tool("c9"), asst("", tc({ call_id: "c9", function: { name: "x" } }))],
    [asst("", "not json")], [asst("", "5")], [asst("", tc(null, { id: "z" }))], [asst("", tc({ id: "z", function: { arguments: "bad" } }))],
    [asst("", tc({ id: "z", function: { name: "", arguments: tc(1) } }))], [asst("", tc({ id: "z", function: { arguments: JSON.stringify({ command: 5 }) } }))],
    [asst("", open, null)], [asst("", open, 0)], [asst("text too", open, 7)], [tool("c1"), user("q"), asst("", open)],
    [asst("", open), user("old")], [user("[Cron delivery: build]\nfailed"), asst("prior")], [user("[Cron delivery: x"), user("older")],
    [asst(null, open), asst("first real"), user("q")], [asst("", open), asst("", open), user("q"), asst("older reply")],
    [user("q"), asst(""), asst("reply")], [asst(""), user("u")], [["system", "s", null, null, 1], user("u")], [user(null), asst("a")],
    [user(""), asst("a")], [user(5)], [asst(5)], [tool(5), asst("", tc({ id: 5, function: { name: "n" } }))], [asst("", tc({ id: [1] }))],
    [user("[From another thread, not typed by the user: \"t\" (session s)]\nbody")], [asst(0, open)],
  ];
  return tails.map((t) => c("tail_info", t));
}

function sortCases(): Call[] {
  const t = (id: unknown, status: unknown, last?: unknown, background?: unknown) => ({ id, status, ...(last !== undefined ? { last_active: last } : {}), ...(background !== undefined ? { background } : {}) });
  const lists: unknown[] = [
    [], [t("b", "idle", 5), t("a", "idle", 5), t("c", "needs_you", 1), t("d", "done", 9), t("e", "working", 2), t("f", "waiting", 3), t("g", "weird", 100)],
    [t("x", "idle", 5), t("y", "idle", 5.0), t("w", "idle", 5.5)], [t("a", "idle"), t("b", "idle", 0), t("c", "idle", null), t("d", "idle", -1)],
    [t("b", "idle", 5), t("a", "idle", "5")], [t("a", "idle", 1), t(2, "idle", 1)], [t("a", "idle", 1), t("b", "done", 1), t(3, "idle", 2)],
    [t("é", "idle", 1), t("z", "idle", 1), t(EMOJI, "idle", 1), t("\uffff", "idle", 1)], [t("a", ["x"], 1)], [{ status: "idle" }, { status: "idle" }],
    [{ id: "a" }], [t("a", "idle", true), t("b", "idle", 1), t("c", "idle", false)], [t(null, "idle", 1), t(null, "idle", 1)], [t(null, "idle", 1), t("a", "idle", 1)],
    [t("a", null, 1), t("b", 5, 1)], "ab", null, [5], [t("a", "idle", 1)],
    Array.from({ length: 70 }, (_, i) => t(`id${(i * 37) % 70}`, ["needs_you", "working", "waiting", "idle", "done", "x"][i % 6], (i * 13) % 7)),
  ];
  return [...lists.map((l) => c("sort_threads", l)), ...lists.map((l) => c("summarize_counts", l)),
    c("summarize_counts", [t("a", "total", 1, true), t("b", "active", 1), t("c", "background", 1, 0), t("d", "idle", 1, "x"), t("e", ["idle"], 1)])];
}

function resultCases(): Call[] {
  const big = "r".repeat(2100);
  return [
    c("with_results", [{ role: "tool", tool_call_id: "c1", name: "t1" }, { role: "tool", tool_call_id: "c2", name: "t2", result: "already there" }],
      [{ role: "tool", tool_call_id: "c1", content: { count: 3 } }, { role: "tool", tool_call_id: "c2", content: "ignored" }]),
    c("with_results", [{ role: "tool", tool_call_id: "a" }, { role: "tool", tool_call_id: "b" }, { role: "user", tool_call_id: "a" }, { role: "tool" }],
      [{ role: "tool", tool_call_id: "a", content: big }, { role: "tool", tool_call_id: "a", content: "second wins" }, { role: "tool", tool_call_id: "b", content: `${EMOJI.repeat(2001)}` },
        { role: "tool", tool_call_id: "", content: "x" }, { role: "user", tool_call_id: "b", content: "x" }, "not a dict", 5, null]),
    c("with_results", [{ role: "tool", tool_call_id: "a" }], [{ role: "tool", tool_call_id: "a", content: null }]),
    c("with_results", [{ role: "tool", tool_call_id: "a" }], [{ role: "tool", tool_call_id: "a", content: [1, "é", 2.5] }]),
    c("with_results", [{ role: "tool", tool_call_id: "a" }], [{ role: "tool", tool_call_id: "a", content: 5 }]),
    c("with_results", [{ role: "tool", tool_call_id: "a" }], [{ role: "tool", tool_call_id: "a", content: "x".repeat(1999) }, { role: "tool", tool_call_id: "b", content: "y".repeat(2000) }]),
    c("with_results", [{ role: "tool", tool_call_id: 1 }], [{ role: "tool", tool_call_id: 1, content: "num id" }]),
    c("with_results", [], null), c("with_results", [{ role: "tool", tool_call_id: "a" }], []), c("with_results", [5], []), c("with_results", [{ role: "tool", tool_call_id: ["x"] }], [{ role: "tool", tool_call_id: "a", content: "x" }]),
    c("with_results", [{ role: "tool", tool_call_id: "a" }], [{ role: "tool", tool_call_id: ["x"], content: "x" }]),
    ...[{ command: "pytest -q\nsecond line" }, { note: "fallback value" }, { path: "  ", query: " q \n2" }, { url: 5, code: "c" }, {}, [], "x", null,
      { name: "", action: "act" }, { z: 1, y: "  later  " }, { text: "x".repeat(100) }, { command: `${EMOJI.repeat(81)}` }, { command: "\u2028first\x85" }, { a: "\n\nb\nc" }].map((a) => c("context", a)),
  ];
}

const SCHEMA = `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, chat_id TEXT, title TEXT, archived INTEGER DEFAULT 0,
  auto_archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0, message_count INTEGER DEFAULT 0, started_at REAL,
  last_activity_at REAL, last_activity_description TEXT, git_branch TEXT, cwd TEXT, parent_session_id TEXT);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, tool_call_id TEXT,
  tool_name TEXT, timestamp REAL, display_kind TEXT, active INTEGER DEFAULT 1, observed INTEGER DEFAULT 0);
CREATE TABLE session_turn_leases (conversation_id TEXT PRIMARY KEY, acquired_at REAL, expires_at REAL);
CREATE TABLE session_admissions (target_session_id TEXT, status TEXT);`;
const q = (s: unknown) => (s === null ? "NULL" : typeof s === "number" ? String(s) : `'${String(s).replaceAll("'", "''")}'`);
const session = (id: string, chat: string, title: unknown, o: Record<string, unknown> = {}) =>
  `INSERT INTO sessions (id, source, chat_id, title, archived, auto_archived, hidden, pinned, message_count, started_at, last_activity_at, last_activity_description, git_branch, cwd)
   VALUES (${[id, o.source ?? "portal", chat, title, o.archived ?? 0, o.auto ?? 0, o.hidden ?? 0, o.pinned ?? 0, o.count ?? 2, o.started ?? NOW - 3000, o.last ?? null, o.desc ?? null, o.branch ?? null, o.cwd ?? null].map(q).join(", ")});\n`;
const msg = (sid: string, role: string, content: unknown, at: unknown, o: Record<string, unknown> = {}) =>
  `INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, timestamp, active, observed) VALUES (${[sid, role, content, o.calls ?? null, o.id ?? null, at, o.active ?? 1, o.observed ?? 0].map(q).join(", ")});\n`;

function inspectorScenario(root: string): Case {
  const home = `${root}/home`, db = `${home}/state.db`, repo = `${root}/repo`, wt = `${root}/wt`;
  let sql = SCHEMA + "\n";
  sql += session("s-ask", "chat-a", "PR fix", { last: NOW - 60, desc: "  Running tests  ", branch: "fix/groups" });
  sql += msg("s-ask", "assistant", "Opened https://github.com/example/portal/pull/99 and preview at https://demo.preview.example.test — ready to merge?\n<signoff>all green</signoff>", NOW - 60);
  sql += session("s-rev", "chat-b", "PR 99: read-only review", { archived: 1, started: NOW - 600, last: NOW - 500 });
  sql += msg("s-rev", "user", '[From another thread, not typed by the user: "PR fix" (session s-ask)]\nReview this PR.', NOW - 550);
  sql += msg("s-rev", "assistant", "Looks clean, no blockers found.", NOW - 500);
  sql += session("s-busy", "chat-c", null, { last: NOW - 700, desc: " compiling ", count: null, pinned: 1, cwd: repo });
  sql += msg("s-busy", "assistant", "", NOW - 700, { calls: tc(call({ command: `cd ${wt} && make` }, "terminal", "k1")) });
  sql += "INSERT INTO session_turn_leases VALUES ('s-busy', 1, " + (NOW + 60) + "), ('s-gone', 1, " + (NOW - 1) + ");\n";
  sql += session("s-q", "chat-c", "queued one", { last: NOW - 5 });
  sql += session("s-paused", "chat-d", "paused", { last: NOW - 5 });
  sql += session("s-started", "chat-d", "started", { last: NOW - 5 });
  sql += "INSERT INTO session_admissions VALUES ('s-q', 'queued'), ('s-paused', 'unknown'), ('s-started', 'started'), ('s-q', 'done');\n";
  sql += session("s-drop", "chat-e", "dropped", { last: NOW - 400 });
  sql += msg("s-drop", "user", "are you there", NOW - 400);
  sql += session("s-hidden", "chat-e", "hidden", { hidden: 1 });
  sql += session("s-slack", "chat-e", "slack", { source: "slack" });
  sql += session("s-inbox", "inbox", "Notifications", { last: NOW - 50 });
  sql += msg("s-inbox", "user", "[Cron delivery: build]\nfailed", NOW - 50);
  sql += session("s-meta", "chat-f", "meta", { last: NOW - 40, started: null });
  sql += msg("s-meta", "assistant", "plain reply", NOW - 40);
  sql += session("s-many", "chat-g", "many", { last: NOW - 30, auto: 1 });
  for (let i = 0; i < 12; i++) sql += msg("s-many", "assistant", `https://github.com/acme/r/pull/${i} https://p${i}.preview.example.test`, NOW - 300 + (i % 4), { calls: tc(call({ command: `git -C /p${i % 10} status && git checkout -b b${i}` })) });
  sql += msg("s-many", "assistant", "inactive https://github.com/acme/r/pull/77", NOW - 1, { active: 0 });
  sql += msg("s-many", "assistant", "observed https://github.com/acme/r/pull/78", NOW - 1, { observed: 1 });
  sql += session("s-tie1", "chat-h", "tie b", { last: NOW - 20 });
  sql += session("s-tie2", "chat-h", "tie a", { last: NOW - 20 });
  const fixture = [
    { kind: "sqlite", path: db, sql },
    { kind: "file", path: `${repo}/.git/HEAD`, text: "ref: refs/heads/main\n" },
    { kind: "file", path: `${wt}/.git`, text: `gitdir: ${repo}/.git/worktrees/wt\n` },
    { kind: "file", path: `${repo}/.git/worktrees/wt/HEAD`, text: "ref: refs/heads/feat/wt\n" },
  ];
  const all = ["chat-a", "chat-b", "chat-c", "chat-d", "chat-e", "inbox", "chat-f", "chat-g", "chat-h", "chat-none"];
  const steps: Call[] = [
    c("now", NOW), kw("Inspector", { home, preview_hosts: ["preview.example.test", ".Preview.Example.Test", ""], own_hosts: ["P0.preview.example.test", ""] }),
    c("Inspector.available"), c("Inspector.state"),
    kw("Inspector.inspect_chats", { hub_status: { "s-meta": "needs you", "s-drop": "working" }, request_sessions: ["s-ask-x"], thread_meta: { "chat-f": { task_state: "waiting", summary: "from meta", links: ["https://x.example.test"] }, "chat-g": { links: null } } }, all),
    c("clock_calls"),
    c("sql", db, msg("s-many", "assistant", "new https://github.com/acme/r/pull/200 https://p0.preview.example.test", NOW - 0.5) + msg("s-ask", "user", "follow up", NOW - 2)),
    c("now", NOW + 400), c("Inspector.inspect_chats", ["chat-g", "chat-a"]), c("Inspector.reset"), c("Inspector.inspect_chats", ["chat-g"]),
    kw("Inspector.inspect_chats", { request_sessions: ["s-ask"] }, ["chat-a"]), c("Inspector.inspect_chats", []), c("clock_calls"),
  ];
  return { name: "inspector", scenario: { root, fixture, steps } };
}

function branchScenario(root: string): Case {
  const home = `${root}/home`;
  const fixture = [
    { kind: "file", path: `${root}/plain/.git/HEAD`, text: "ref: refs/heads/feat/one\n" },
    { kind: "dir", path: `${root}/plain/a/b/c/d/e/f/g/h/i` },
    { kind: "file", path: `${root}/detached/.git/HEAD`, text: "0123456789abcdef0123456789abcdef01234567\n" },
    { kind: "file", path: `${root}/wt/.git`, text: `gitdir: ${root}/plain/.git/worktrees/wt` },
    { kind: "file", path: `${root}/plain/.git/worktrees/wt/HEAD`, text: "ref: refs/heads/wt/branch" },
    { kind: "file", path: `${root}/relwt/.git`, text: "gitdir: ../plain/.git/worktrees/wt\n" },
    { kind: "file", path: `${root}/nogitdir/.git`, text: "something else" },
    { kind: "file", path: `${root}/nogitdir/HEAD`, text: "ref: refs/heads/odd" },
    { kind: "file", path: `${root}/badhead/.git`, text: `gitdir: ${root}/missing` },
    { kind: "file", path: `${root}/latin/.git/HEAD`, hex: "7265663a20726566732f68656164732fff6262" },
    { kind: "file", path: `${root}/crlf/.git/HEAD`, text: "ref: refs/heads/win\r\n" },
    { kind: "file", path: `${root}/other/.git/HEAD`, text: "ref: refs/tags/v1" },
    { kind: "file", path: `${root}/unicode/.git/HEAD`, text: `ref: refs/heads/é/${EMOJI}` },
    { kind: "dir", path: `${root}/headdir/.git/HEAD` },
    { kind: "file", path: `${root}/locked/.git/HEAD`, text: "ref: refs/heads/locked", mode: 0 },
    { kind: "dir", path: `${home}/proj` },
    { kind: "file", path: `${root}/.git/HEAD`, text: "ref: refs/heads/above-home" },
    { kind: "symlink", path: `${root}/link`, target: `${root}/plain` },
  ];
  const paths = ["plain", "plain/a", "plain/a/b/c/d/e/f/g", "plain/a/b/c/d/e/f/g/h", "plain/a/b/c/d/e/f/g/h/i", "detached", "wt", "relwt", "nogitdir", "badhead", "latin", "crlf", "other",
    "unicode", "headdir", "locked", "home", "home/proj", "missing/dir", "link", "plain//a/./b/..", "plain/"];
  const steps: Call[] = [
    ...paths.map((p) => ({ fn: "checkout_branch", args: [`${root}/${p}`], home })),
    { fn: "checkout_branch", args: ["relative/path"], home }, { fn: "checkout_branch", args: [""], home }, { fn: "checkout_branch", args: ["/"], home },
    { fn: "checkout_branch", args: [5], home }, { fn: "checkout_branch", args: [null], home }, { fn: "checkout_branch", args: [`${root}/plain\0x`], home },
    { fn: "checkout_branch", args: [`${root}/plain`], home: `${root}/plain` }, { fn: "checkout_branch", args: [`${root}/plain/a`], home: `${root}/plain/` },
  ];
  return { name: "checkout_branch", scenario: { root, fixture, steps } };
}

/** Every case, with fixture files under `root`. */
export function cases(root: string): Case[] {
  return [
    ...urlCases(), ...toolPlaceCases(), ...snippetCases(), ...classifyCases(), ...backgroundCases(), ...tailCases(), ...sortCases(), ...resultCases(),
    inspectorScenario(`${root}/inspector`), branchScenario(`${root}/branch`),
  ];
}
