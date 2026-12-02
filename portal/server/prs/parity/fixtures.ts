/** Builds the on-disk fixtures both sides read: a made-up state.db, shepherd seed dbs and cache files. */
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { pr } from "./cases.ts";

const W = "https://github.com/example-org/widgets/pull/";
const A = "https://github.com/example-org/api/pull/";

function sessionsSchema(db: Database) {
  db.run(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, chat_id TEXT, title TEXT,
    archived INTEGER NOT NULL DEFAULT 0, started_at REAL NOT NULL, last_activity_at REAL)`);
  db.run(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT, tool_call_id TEXT, tool_calls TEXT, timestamp REAL NOT NULL)`);
}

function stateDb(path: string, fts: boolean) {
  const db = new Database(path, { create: true });
  sessionsSchema(db);
  if (fts) {
    db.run("CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id')");
    db.run("CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid, content) VALUES (new.id, COALESCE(new.content, '')); END");
  }
  const sessions: Array<[string, string, string | null, string | null, number, number, number | null]> = [
    ["lead-sess", "portal", "chat-lead", "Monthly Rent Lead", 0, 100, 200],
    ["worker-sess", "portal", "chat-worker", "PR worker", 1, 100, 150],
    ["solo-sess", "portal", "chat-solo", "Standalone chat", 0, 100, 160],
    ["s-a1", "portal", "chat-a", "Old title", 0, 10, 20],
    ["s-a2", "portal", "chat-a", "Fix widgets ✨", 0, 30, 300],
    ["s-slack", "slack", "C0EXAMPLE", "slack thread", 0, 50, null],
    ["s-desk", "desktop", null, "desk", 1, 40, 45],
    ["s-cron", "cron", null, "cron", 0, 1, 1],
    ["s-cli", "cli", null, null, 0, 5, null],
  ];
  const addSession = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const s of sessions) addSession.run(...s);
  const created = JSON.stringify([{ id: "call_1", function: { name: "terminal", arguments: '{"command":"gh pr create --title x"}' } }]);
  const notCreated = JSON.stringify([{ id: "call_x", function: { name: "terminal", arguments: '{"command":"gh pr view"}' } }]);
  const messages: Array<[string, string, string | null, string | null, string | null, number]> = [
    ["s-a1", "assistant", null, null, created, 11],
    ["s-a1", "tool", `${W}101\n`, "call_1", null, 12],
    ["s-slack", "user", `please look at ${W}101 and ${W}102`, null, null, 51],
    ["s-slack", "assistant", `${W}102 done`, null, null, 52],
    ["s-desk", "user", "github.com/example-org/widgets/pull/102", null, null, 41],
    ["s-cron", "user", `${W}103`, null, null, 1],
    ["s-cli", "tool", `gh pr list: ${W}103 ${W}104 ${A}105`, "call_list", null, 6],
    ["s-cli", "assistant", `${W}1010 is a different one`, null, null, 7],
    ["s-cli", "assistant", `see ${W}106`, null, null, 8],
    ["s-a2", "user", `re: ${A}105`, null, null, 301],
    ["worker-sess", "assistant", null, null, "not json gh pr create call_9", 120],
    ["worker-sess", "tool", `Created ${W}104`, "call_9", null, 121],
    ["solo-sess", "user", `digest ${W}104 ${W}201 ${W}202 ${W}203 ${W}204`, null, null, 140],
    ["lead-sess", "assistant", null, null, notCreated, 180],
    ["lead-sess", "tool", `${W}104`, "call_x", null, 181],
    ["lead-sess", "assistant", `${W}104 again`, null, null, 182.5],
    ["s-desk", "user", `four links: ${W}107 ${W}301 ${W}302 ${W}303`, null, null, 44],
  ];
  const addMessage = db.prepare("INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?, ?)");
  for (const m of messages) addMessage.run(...m);
  db.close();
}

function seedDb(path: string, rows: Array<Uint8Array | string>) {
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE snapshots (id INTEGER PRIMARY KEY, view BLOB)");
  for (const v of rows) db.prepare("INSERT INTO snapshots (view) VALUES (?)").run(v);
  db.close();
}

const gz = (text: string) => Bun.gzipSync(new TextEncoder().encode(text));

export function buildFixtures(dir: string) {
  stateDb(join(dir, "state.db"), true);
  stateDb(join(dir, "nofts.db"), false);
  mkdirSync(join(dir, "home"), { recursive: true });
  copyFileSync(join(dir, "state.db"), join(dir, "home", "state.db"));
  writeFileSync(join(dir, "garbage.db"), "this is not a database, just text that is long enough to have a header");
  const view = (n: number) => new Uint8Array(deflateSync(JSON.stringify({ viewer: "alice", taken_at: 1_700_000_000, prs: [pr(n)], merged: [] })));
  seedDb(join(dir, "shepherd.db"), [view(1), view(2)]);
  seedDb(join(dir, "shepherd-empty.db"), []);
  seedDb(join(dir, "shepherd-bad.db"), ["nope"]);
  writeFileSync(join(dir, "cache-garbage.gz"), "not gzip at all");
  writeFileSync(join(dir, "cache-notjson.gz"), gz("{not json"));
  writeFileSync(join(dir, "cache-noprs.gz"), gz('{"raw": {"x": 1}}'));
  writeFileSync(join(dir, "cache-list.gz"), gz("[1]"));
  writeFileSync(join(dir, "cache-odd.gz"), gz('{"raw": {"prs": [], "n": 1.0, "u": "\\u00e9"}, "inferred": [1], "state_db": 5}'));
}
