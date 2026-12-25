/**
 * Replays searches of one made-up home through the TypeScript and Blood `search_context` and compares the whole answer.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/:
 *   bun compare_access/context.ts /tmp/context /tmp/context.jsonl && blood run --release nako_compare_access.main -- /tmp/context.jsonl
 *
 * Every person, message and document is invented. The folder is made new each time.
 */
import "../compare/offline.ts";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { load } from "./checkout.ts";
const { openDatabase } = await load("agent/src/db/database.ts");
const { PlatformLog } = await load("agent/src/db/platform-log.ts");
const { SessionStore } = await load("agent/src/db/sessions.ts");
const { googleHistory } = await load("agent/src/db/work.ts");
const { createCoreContextTools } = await load("agent/src/tools/context-core.ts");
const { ToolRegistry } = await load("agent/src/tools/registry.ts");
const { portalContextPolicy } = await load("portal/server/gateway/context.ts");

const home = process.argv[2]!, path = `${home}/nako.db`, docs = `${home}/doc-store`;
rmSync(home, { recursive: true, force: true }); mkdirSync(`${docs}/repo/.git/refs/heads`, { recursive: true }); mkdirSync(`${home}/bare`);
writeFileSync(`${docs}/repo/.git/HEAD`, "ref: refs/heads/main\n"); writeFileSync(`${docs}/repo/.git/packed-refs`, "# pack-refs\nabc123 refs/heads/main\n");
const db = await openDatabase(path), store = new SessionStore(db), log = new PlatformLog(store);
let at = 1000;
const chat = async (options: object, ...said: [string, string | null, object?][]) => {
  const s = await store.createSession({ source: "portal", userId: "owner", ...options } as any);
  for (const [role, content, more] of said) await store.appendMessage({ sessionId: s.id, role, content, timestamp: at++, ...more } as any);
  return s.id;
};
await store.setKv("portal:role:ann", "user"); await store.setKv("portal:name:ann", "Ann"); await store.setKv("portal:role:bo", "admin");
const mine = await chat({ chatId: "mine", title: "Posters" }, ["user", "the heron poster"], ["assistant", "A heron on blue, \"quoted\" 😀"], ["tool", "heron tool output"], ["assistant", "heron call", { toolCalls: "[]" }], ["user", "hidden heron", { displayKind: "handoff_hidden" }], ["assistant", `heron ${"é😀 ".repeat(3000)}end`]);
await chat({ chatId: "quick", temporary: true }, ["user", "temporary heron"]);
await chat({ chatId: "machine-7" }, ["assistant", "heron on a screen"]);
await chat({ chatId: "it's" }, ["user", "heron in an odd chat"]);
await chat({ source: "cron", chatId: "job:1" }, ["assistant", "heron from a job"]);
await chat({ source: "slack", chatId: "C1:1.0", userId: "UMATE" }, ["user", "early slack heron", { sender: { type: "user", id: "UMATE" } }]);
const imported = await chat({ source: "slack", chatId: "C9:9.0", userId: "UMATE" }, ["user", "imported heron", { timestamp: 9e9 }]);
await db.db.updateTable("sessions").set({ profile_name: "work" }).where("id", "=", imported).execute();
await chat({ chatId: "a", userId: "member", accountId: "ann" }, ["user", "ann's heron"], ["assistant", "reply about a heron"], ["assistant", "heron MEDIA:/x.png"], ["assistant", "failed heron", { finishReason: "failure" }], ["user", "heron process", { sender: { type: "process", id: null } }]);
await chat({ chatId: "b", userId: "member", accountId: "bo" }, ["user", "bo's heron"]);
await chat({ chatId: "c", userId: "member", accountId: "gone" }, ["user", "a former member's heron"]);
await chat({ chatId: "google-private-1", userId: "member", accountId: "ann" }, ["assistant", "heron in private mail"]);
await chat({ chatId: "mail", userId: "member", accountId: "ann" }, ["assistant", "heron in mixed mail"]); await store.setKv(googleHistory("ann", "mail"), "1");
await chat({ chatId: "inbox", userId: "member", accountId: "ann" }, ["assistant", "heron in an inbox"]);
await store.setKv("gateway-channel:default:slack:C1", "birds");
const event = (platform: string, kind: string, text: string | null, more: object = {}) => db.db.insertInto("platform_events").values({ at: at++, profile: "default", platform, kind, channel: "C1", message_id: `${at}.0`, user_id: "UMATE", user_name: "Mira", text, ...more } as any).execute();
await event("slack", "message", "herons looking off"); await event("slack", "sent", "Nako on the heron", { thread_id: "1.0" }); await event("slack", "decision", "heron decision"); await event("slack", "deleted", null);
await event("discord", "message", "discord heron", { channel: "77", user_name: null }); await event("discord", "message", "another profile's heron", { profile: "other" }); await event("notes", "message", "heron note");
await log.putItem({ source: "github", channel: "made/up", id: "42", text: "heron pull request", userName: "robin", url: "https://example.com/42" } as any);
await chat({ source: "slack", chatId: "C1:2.0", userId: "UMATE" }, ["user", "logged slack heron"]);

const index = new Database(`${docs}/index.sqlite`);
index.run("CREATE TABLE docs (doc_id TEXT PRIMARY KEY, source TEXT, account TEXT, remote_id TEXT, name TEXT, mime_type TEXT, doc_type TEXT, folder_path TEXT, last_modifying_user TEXT NOT NULL DEFAULT '', modified_time TEXT, version TEXT, head_revision_id TEXT, web_view_link TEXT, local_path TEXT, base_commit TEXT, trashed INTEGER, last_synced_at TEXT, meta_json TEXT)");
index.run("CREATE TABLE chunks (id INTEGER PRIMARY KEY, doc_id TEXT, chunk_index INTEGER, location TEXT, deep_link TEXT, content TEXT)");
index.run("CREATE VIRTUAL TABLE chunks_fts USING fts5(title, folder_path, location, content, tokenize='porter unicode61')");
let part = 0;
const doc = (id: string, source: string, remote: string, name: string, trashed: number, time: string, ...texts: string[]) => {
  index.query("INSERT INTO docs VALUES (?, ?, 'work', ?, ?, '', 'doc', 'Birds/Plans', ?, ?, '5', 'r5', 'https://example.com/d', ?, 'c0', ?, '2026-12-01', '{}')").run(id, source, remote, name, trashed ? "" : "Mira", time, `drive/${name}`, trashed);
  texts.forEach((text, i) => { index.query("INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?)").run(++part, id, i, `Heading: ${i}`, i ? "" : `https://example.com/${id}#0`, text); index.query("INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, 'Birds/Plans', ?, ?)").run(part, name, `Heading: ${i}`, text); });
};
doc("gdrive:work:d1", "gdrive", "d1", "Heron plan", 0, "2026-12-04T12:00:00Z", "Count every heron.", "Nothing here", "Herons again");
doc("gdrive:work:d2", "gdrive", "same", "Kites", 0, "", "kite and heron"); doc("gdrive:home:d2", "gdrive", "same", "Kites 2", 0, "2026-01-01", "kite");
doc("gdrive:work:old", "gdrive", "old", "Old heron", 1, "2026-12-05", "trashed heron"); doc("erp:one", "erp_context", "one", "Ledger heron", 0, "2026-12-06", "ledger heron"); doc("odd", "erp_context", "odd", "Odd", 0, "2026-12-06", "odd heron");
index.close(); const judged = new Database(`${docs}/search_log.sqlite`); judged.run("CREATE TABLE search_judgments (id INTEGER PRIMARY KEY AUTOINCREMENT, search_id TEXT, timestamp TEXT NOT NULL, query TEXT NOT NULL, outcome TEXT NOT NULL, doc_id TEXT NOT NULL, chunk_location TEXT NOT NULL DEFAULT '', how_found TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '')"); judged.close();

const loop = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) FROM c";
const list = (sql: string, ...params: unknown[]) => ({ sql, ...(params.length && { params }), limit: 200 });
const cases: any[] = [
  ...["heron", "HERONS", '"the heron"', "heron OR kite", "heron NOT blue", "AND heron OR", '"', "her*on", "  ", "é", "nothing-like-this", "heron\"s", "quoted"].map(query => ({ query })),
  ...[["chat"], ["slack"], ["discord", "github"], ["doc"], ["doc", "chat"], [], ["mail"]].map(channels => ({ query: "heron", channels })), { query: "heron", limit: 3 }, { query: "heron", limit: 1 }, { query: "heron", limit: 0 },
  ...["1970-01-01T00:16:43Z", "1970-01-01T00:16:43.500+00:00", "2026", "2026-12", "2026-12-05", "", "soon", "2026-13-01"].flatMap(d => [{ query: "heron", after: d }, { query: "heron", before: d }]),
  list("SELECT * FROM context ORDER BY id"), ...["context_chat", "context_event", "context_doc", "sessions", "messages", "platform_events", "hits", "logged"].map(v => list(`SELECT * FROM ${v} ORDER BY 1`)),
  { query: "heron", sql: "SELECT * FROM hits ORDER BY rank", max_cell: 200 }, { query: "heron", sql: "SELECT m.content FROM hits h JOIN messages m ON 'chat:' || m.id = h.id ORDER BY m.id", max_cell: 201 }, { sql: "SELECT id FROM messages", limit: 2 },
  ...["messages_fts", "kv", "docs", "chunks", "docs.docs", "docs.chunks", "turn_traces", "main.sessions", "nope", "sqlite_master", "chunks_fts", "docs.chunks_fts"].map(v => list(`SELECT * FROM ${v}`)),
  ...["DELETE FROM messages", "DELETE FROM docs.chunks", "INSERT INTO hits(rank) VALUES (1)", "CREATE TEMP TABLE x(y)", "DROP VIEW temp.sessions", "ATTACH 'x' AS y", "attach database ':memory:' as y", "PRAGMA query_only = 0", "SELECT * FROM pragma_database_list", "SELECT 'attach pragma' AS a", "SELECT 1 -- attach\n AS a", "SELECT 1 /* pragma */ AS a", "SELECT /* attach", "SELECT 'it''s attach' AS a", "SELECT 1 AS reattached",
    "SELECT 1; SELECT 2", "", "-- only", "SELEC 1", "SELECT nope FROM messages", "SELECT 1 AS a WHERE 0", "SELECT 1.0 AS a, 0.1 AS b, 9e999 AS c, x'00ff' AS d, NULL AS e, -7 AS f, 1e21 AS g, 5000000000 AS h", "SELECT json_extract('{', '$.a') AS j", "SELECT abs(-9223372036854775808) AS a", "VALUES (1, 'é')", "SELECT count(*) FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT 1000) SELECT n FROM c)"].map(sql => ({ sql })),
  { sql: "SELECT ? AS a, ? AS b, ? AS c", params: ["x", 2, null] }, { sql: "SELECT typeof(?) AS a, typeof(?) AS b, typeof(?) AS c", params: [1, 1.5, 3000000000] }, { sql: "SELECT ? AS a, ? AS b", params: [1] }, { sql: "SELECT ? AS a" }, { sql: "SELECT 1 AS a", params: [1] }, { sql: "SELECT ?2 AS a, ?1 AS b", params: [1, 2] }, { sql: "SELECT 1 AS a", params: [true] },
  ...["gdrive:work:d1", "d1", "same", "gdrive:home:d2", "old", "erp:one", "one", "odd", "gone"].flatMap(doc_id => [{ doc_id }, { doc_id, limit: 1 }]), { doc_id: "d1", query: "heron" }, {}, { log_outcome: "hit" }, { log_outcome: "maybe", doc_id: "d1" },
  { log_outcome: "miss", doc_id: "d1", query: " heron ", how_found: "rg", notes: "n" }, { log_outcome: "hit", doc_id: "erp:one" }, { log_outcome: "hit", doc_id: "d1", query: "heron", sql: "SELECT 1" },
];
const readers = [{ members: true }, { members: false }, { members: true, erp: true }, { members: true, github: true }, { members: true, erp: true, github: true }];
const out: string[] = []; let found = 0, refused = 0;
// The log's row numbers count up, so each side writes to its own copy.
const { cpSync } = await import("node:fs"); cpSync(docs, `${home}/blood-store`, { recursive: true });
const ask = async (args: object, reader: any, chatId: string, storeRoot: string | undefined, seenAs: string) => {
  const registry = new ToolRegistry();
  registry.registerAll(createCoreContextTools({ rootHome: home, env: { NAKO_DOC_STORE: storeRoot }, path, policy: { ...portalContextPolicy(), reader: async () => ({ all: true, ...(reader.members && { portal: "owner" as const }) }) } }).filter(t => t.name === "search_context"));
  const accounts = { erp: reader.erp ? "x" : null, github: reader.github ? "x" : null, google: null };
  const want: any = await registry.call("search_context", args, { sessionId: mine, accountId: "default", chatId, rootHome: home, cwd: home, ...((reader.erp || reader.github) && { work: { accounts, scope: "x", sources: new Set() } }) } as any);
  if (want.error) refused++; else found++;
  // Blood text can't hold half an emoji, so a cut through one drops it.
  out.push(JSON.stringify({ kind: "context", db: path, store: seenAs, chat: chatId, reader, args, want: [JSON.stringify(want).replace(/\\ud[89a-f][0-9a-f]{2}/g, "").replaceAll(`${storeRoot}/`, `${seenAs}/`)] }));
};
for (const reader of readers) for (const args of cases) await ask(args, reader, "mine", docs, `${home}/blood-store`);
for (const args of [{ query: "heron" }, list("SELECT content FROM messages ORDER BY id"), list("SELECT id FROM sessions ORDER BY id")]) for (const id of ["quick", "it's", "@db", ""]) await ask(args, readers[0], id, docs, `${home}/blood-store`);
for (const args of [{ query: "heron" }, { doc_id: "d1" }, { query: "heron", channels: ["doc"] }, list("SELECT channel FROM context ORDER BY id"), list("SELECT * FROM docs.docs")]) await ask(args, readers[0], "mine", `${home}/bare`, `${home}/bare`);
if (process.argv[4] === "slow") await ask({ sql: loop }, readers[0], "mine", docs, `${home}/blood-store`);
await db.close(); writeFileSync(process.argv[3]!, out.join("\n")); console.log({ found, refused }); process.exit(0);
