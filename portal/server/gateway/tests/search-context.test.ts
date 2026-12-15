import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import { PlatformLog } from "../../../../agent/src/db/platform-log.ts";
import { publicationKey, SessionStore } from "../../../../agent/src/db/sessions.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { createContextTools } from "../context.ts";
import { createBuiltinTools } from "../tools/index.ts";
import { createCoreTools } from "../../../../agent/src/tools/core.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function seedDocStore(profileHome: string) {
  const storeRoot = join(profileHome, "doc-store");
  const repoGit = join(storeRoot, "repo", ".git", "refs", "heads");
  mkdirSync(repoGit, { recursive: true });
  writeFileSync(join(storeRoot, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repoGit, "main"), "abc123def4567890abc123def4567890abc123de\n");

  const db = new Database(join(storeRoot, "index.sqlite"));
  db.run(`
    CREATE TABLE docs (
      doc_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      remote_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      doc_type TEXT NOT NULL DEFAULT 'other',
      folder_path TEXT NOT NULL DEFAULT '',
      parents_json TEXT NOT NULL DEFAULT '[]',
      owners_json TEXT NOT NULL DEFAULT '[]',
      last_modifying_user TEXT NOT NULL DEFAULT '',
      modified_time TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      head_revision_id TEXT NOT NULL DEFAULT '',
      md5_checksum TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER,
      web_view_link TEXT NOT NULL DEFAULT '',
      local_path TEXT NOT NULL DEFAULT '',
      base_commit TEXT NOT NULL DEFAULT '',
      trashed INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      location TEXT NOT NULL,
      deep_link TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      line_start INTEGER,
      line_end INTEGER
    );
    CREATE VIRTUAL TABLE chunks_fts USING fts5(
      title, folder_path, location, content, tokenize='porter unicode61'
    );
  `);

  const insertDoc = db.query(`
    INSERT INTO docs(doc_id, source, account, remote_id, name, mime_type, doc_type, folder_path, modified_time, version, head_revision_id, web_view_link, local_path, trashed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertChunk = db.query(`
    INSERT INTO chunks(doc_id, chunk_index, location, deep_link, content) VALUES (?, ?, ?, ?, ?)
  `);
  const insertFts = db.query(`
    INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, ?, ?, ?)
  `);

  insertDoc.run(
    "gdrive:work:doc1",
    "gdrive",
    "work",
    "doc1",
    "Op Model Logic",
    "application/vnd.google-apps.document",
    "doc",
    "Finance x Nako/Operating Model Forecast",
    "2026-12-04T12:00:00Z",
    "5",
    "rev_5",
    "https://docs.google.com/document/d/doc1/edit",
    "drive/work/Finance x Nako/Operating Model Forecast/Op Model Logic__doc1",
    0,
  );
  const c1 = insertChunk.run(
    "gdrive:work:doc1",
    0,
    "Heading: Monthly Vintages",
    "https://docs.google.com/document/d/doc1/edit#heading=h.vintages",
    "Decide whether or not to capitalize monthly vintage scrap-rate curves for credit loss reserves.",
  );
  insertFts.run(
    Number(c1.lastInsertRowid),
    "Op Model Logic",
    "Finance x Nako/Operating Model Forecast",
    "Heading: Monthly Vintages",
    "Decide whether or not to capitalize monthly vintage scrap-rate curves for credit loss reserves.",
  );
  const c1b = insertChunk.run(
    "gdrive:work:doc1",
    1,
    "Heading: Loss Reserves",
    "https://docs.google.com/document/d/doc1/edit#heading=h.reserves",
    "Revenue not recognized until delivery completes.",
  );
  insertFts.run(
    Number(c1b.lastInsertRowid),
    "Op Model Logic",
    "Finance x Nako/Operating Model Forecast",
    "Heading: Loss Reserves",
    "Revenue not recognized until delivery completes.",
  );

  insertDoc.run(
    "gdrive:work:sheet1",
    "gdrive",
    "work",
    "sheet1",
    "Close Schedule",
    "application/vnd.google-apps.spreadsheet",
    "sheet",
    "Finance x Nako/Month End Close",
    "2026-11-15T08:00:00Z",
    "2",
    "",
    "https://docs.google.com/spreadsheets/d/sheet1/edit",
    "drive/work/Finance x Nako/Month End Close/Close Schedule__sheet1",
    0,
  );
  const c2 = insertChunk.run(
    "gdrive:work:sheet1",
    0,
    "Tab: Summary, Rows 1-25",
    "https://docs.google.com/spreadsheets/d/sheet1/edit#gid=0&range=A1:D25",
    "R2: November | vintage cohort | 12500 [=SUM(C2:C10)]",
  );
  insertFts.run(
    Number(c2.lastInsertRowid),
    "Close Schedule",
    "Finance x Nako/Month End Close",
    "Tab: Summary, Rows 1-25",
    "R2: November | vintage cohort | 12500 [=SUM(C2:C10)]",
  );

  insertDoc.run(
    "gdrive:work:trashed1",
    "gdrive",
    "work",
    "trashed1",
    "Old Vintage Draft",
    "application/vnd.google-apps.document",
    "doc",
    "Finance x Nako/Archive",
    "2026-12-05T00:00:00Z",
    "1",
    "rev_1",
    "https://docs.google.com/document/d/trashed1/edit",
    "drive/work/Finance x Nako/Archive/Old Vintage Draft__trashed1",
    1,
  );
  const c3 = insertChunk.run(
    "gdrive:work:trashed1",
    0,
    "Heading: Deleted",
    "https://docs.google.com/document/d/trashed1/edit#heading=h.del",
    "Old vintage numbers should not appear in active search.",
  );
  insertFts.run(
    Number(c3.lastInsertRowid),
    "Old Vintage Draft",
    "Finance x Nako/Archive",
    "Heading: Deleted",
    "Old vintage numbers should not appear in active search.",
  );

  db.close();
  return storeRoot;
}

describe("search_context", () => {
  test("searches chats, Slack and docs in one ranked list of same-shaped rows, with filters, sql and doc reads", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-context-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const storeRoot = seedDocStore(home);
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const access = new AccessStore(store);

    // A portal chat from before Slack logging began, and a Slack chat whose messages are also in the platform log.
    const portal = await store.createSession({ source: "portal", chatId: "p1" });
    await store.appendMessage({ sessionId: portal.id, role: "user", content: "what did we decide on the vintage curve", timestamp: 1_000 });
    const slackChat = await store.createSession({ source: "slack", userId: "U1", chatId: "C1:1.0" });
    const log = new PlatformLog(store);
    await log.record({ profile: "default", platform: "slack", kind: "message", channel: "C1", messageId: "1.0", userId: "U1", userName: "robin", text: "vintage curve looks off" });
    await store.appendMessage({ sessionId: slackChat.id, role: "user", content: "vintage curve looks off", sender: { type: "user", id: "U1" } });
    await store.setKv("gateway-channel:default:slack:C1", "demo-project");

    const built = createBuiltinTools({ profileHome: home, sessions: store, access, historyPath: path });
    cleanups.push(() => built.shutdown());
    const as = (sessionId: string, platform: string): ToolContext => ({ sessionId, platform, profileName: "default", profileHome: home, cwd: home });
    const call = async (args: unknown, ctx = as(portal.id, "portal")) => (await built.registry.call("search_context", args, ctx)) as Record<string, any>;

    // One query reaches every channel; the Slack message shows once, and the trashed doc not at all.
    const all = await call({ query: "vintage" });
    expect(all.results.map((r: any) => [r.channel, r.place]).toSorted()).toEqual([
      ["chat", "p1"],
      ["doc", "Close Schedule"],
      ["doc", "Op Model Logic"],
      ["slack", "#demo-project"],
    ]);
    const slack = all.results.find((r: any) => r.channel === "slack");
    expect(slack).toMatchObject({ who: "robin", place_id: "C1", link: "slack:C1/1.0" });
    expect(all.results.find((r: any) => r.place === "Op Model Logic").link).toBe("https://docs.google.com/document/d/doc1/edit#heading=h.vintages");

    // Channel and date filters narrow it.
    expect((await call({ query: "vintage", channels: ["doc"] })).results.map((r: any) => r.place_id).toSorted()).toEqual(["gdrive:work:doc1", "gdrive:work:sheet1"]);
    expect((await call({ query: "vintage", channels: ["chat", "slack"], before: "1970-01-02" })).results.map((r: any) => r.channel)).toEqual(["chat"]);

    // Freeform sql reads every source through the same view, and refuses writes.
    const bySource = await call({ sql: "SELECT channel, COUNT(*) FROM context WHERE text LIKE '%vintage%' GROUP BY channel ORDER BY channel" });
    expect(bySource.rows).toEqual([["chat", 1], ["doc", 2], ["slack", 1]]);
    const hits = await call({ query: "vintage", sql: "SELECT channel FROM hits WHERE channel = 'slack'" });
    expect(hits.rows).toEqual([["slack"]]);
    expect(await call({ sql: "DELETE FROM messages" })).toMatchObject({ error: expect.any(String) });
    expect(await store.getMessages(portal.id)).toHaveLength(1);
    // Without a local chat file (Postgres), docs are still searched and still can't be written.
    const docsOnly = createContextTools({ profileHome: home, env: {} }).find((t) => t.name === "search_context")!;
    const bare = { channels: ["doc"], params: [], limit: 30, max_cell: 4000 };
    expect(await docsOnly.execute({ ...bare, sql: "DELETE FROM docs.chunks" } as never, as(portal.id, "portal"))).toMatchObject({ error: expect.any(String) });
    expect(((await docsOnly.execute({ ...bare, query: "vintage" } as never, as(portal.id, "portal"))) as { results: unknown[] }).results).toHaveLength(2);

    // A doc reads in full by id, and a judgment is recorded against the store's commit.
    const single = await call({ doc_id: "gdrive:work:doc1", limit: 1 });
    expect(single).toMatchObject({ doc: { name: "Op Model Logic" }, total_chunks: 2, has_more: true });
    expect(await call({ log_outcome: "miss", query: "bad debt", doc_id: "gdrive:work:doc1", how_found: "rg" })).toMatchObject({ recorded: true, index_commit: "abc123def4567890abc123def4567890abc123de" });
    const logDb = new Database(join(storeRoot, "search_log.sqlite"), { readonly: true });
    expect(logDb.query("SELECT outcome, doc_id, how_found FROM search_judgments").all()).toEqual([{ outcome: "miss", doc_id: "gdrive:work:doc1", how_found: "rg" }]);
    logDb.close();

    // A Slack coworker sees only their own chats and traffic, and no docs.
    const theirs = await store.createSession({ source: "slack", userId: "U2", chatId: "C2:2.0" });
    await store.appendMessage({ sessionId: theirs.id, role: "user", content: "vintage from two", sender: { type: "user", id: "U2" } });
    const coworker = await call({ query: "vintage" }, as(slackChat.id, "slack"));
    expect(coworker.results.map((r: any) => r.channel)).toEqual(["slack"]);
    expect(coworker.scope).toBeTruthy();
    expect(await call({ doc_id: "gdrive:work:doc1" }, as(slackChat.id, "slack"))).toMatchObject({ error: expect.any(String) });
  });

  test("isolates chats, platform events, and sql queries per profile", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-profile-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const access = new AccessStore(store);
    const log = new PlatformLog(store);

    const defPortal = await store.createSession({ source: "portal", chatId: "dp1", title: "Default Chat", profileName: "default" });
    await store.appendMessage({ sessionId: defPortal.id, role: "user", content: "secret lantern default", timestamp: 1_000 });
    const workPortal = await store.createSession({ source: "portal", chatId: "wp1", title: "Work Chat", profileName: "work" });
    await store.appendMessage({ sessionId: workPortal.id, role: "user", content: "secret lantern work", timestamp: 1_000 });

    const defSlack = await store.createSession({ source: "slack", userId: "U1", chatId: "C1:1.0", profileName: "default" });
    const workSlack = await store.createSession({ source: "slack", userId: "U1", chatId: "C9:9.0", profileName: "work" });
    await log.record({ profile: "default", platform: "slack", kind: "message", channel: "C1", messageId: "1.0", userId: "U1", userName: "robin", text: "lantern slack default" });
    await log.record({ profile: "work", platform: "slack", kind: "message", channel: "C9", messageId: "9.0", userId: "U1", userName: "robin", text: "lantern slack work" });
    await store.appendMessage({ sessionId: defSlack.id, role: "user", content: "lantern slack default", sender: { type: "user", id: "U1" } });
    await store.appendMessage({ sessionId: workSlack.id, role: "user", content: "lantern slack work", sender: { type: "user", id: "U1" } });

    const built = createBuiltinTools({ profileHome: home, sessions: store, access, historyPath: path });
    cleanups.push(() => built.shutdown());
    const ctx = (profileName: string, sessionId: string, platform: string): ToolContext => ({ sessionId, platform, profileName, profileHome: home, cwd: home });
    const call = async (args: unknown, c: ToolContext) => (await built.registry.call("search_context", args, c)) as Record<string, any>;

    // Full-text query sees only the active profile's chats and platform events.
    const defHits = await call({ query: "lantern" }, ctx("default", defPortal.id, "portal"));
    expect(defHits.results.map((r: any) => [r.channel, r.place_id]).toSorted()).toEqual([
      ["chat", defPortal.id],
      ["slack", "C1"],
    ]);
    const workHits = await call({ query: "lantern" }, ctx("work", workPortal.id, "portal"));
    expect(workHits.results.map((r: any) => [r.channel, r.place_id]).toSorted()).toEqual([
      ["chat", workPortal.id],
      ["slack", "C9"],
    ]);

    // Raw SQL queries over views and history tables stay within the active profile.
    const workSessions = await call({ sql: "SELECT id FROM sessions" }, ctx("work", workPortal.id, "portal"));
    expect(workSessions.rows.map((r: any) => r[0]).toSorted()).toEqual([workPortal.id, workSlack.id].toSorted());
    expect((await call({ sql: "SELECT content FROM messages WHERE content LIKE '%lantern%' ORDER BY content" }, ctx("work", workPortal.id, "portal"))).rows).toEqual([
      ["lantern slack work"],
      ["secret lantern work"],
    ]);
    expect((await call({ sql: "SELECT channel FROM platform_events" }, ctx("work", workPortal.id, "portal"))).rows).toEqual([["C9"]]);

    // Attempts to reach cross-profile tables or attach another database are blocked or empty.
    expect((await call({ sql: "SELECT * FROM messages_fts" }, ctx("work", workPortal.id, "portal"))).rows).toEqual([]);
    expect(await call({ sql: "SELECT * FROM main.sessions" }, ctx("work", workPortal.id, "portal"))).toMatchObject({ error: expect.any(String) });
    expect(await call({ sql: `ATTACH DATABASE '${path}' AS leaked` }, ctx("work", workPortal.id, "portal"))).toMatchObject({ error: expect.any(String) });
    expect(await call({ sql: "SELECT * FROM pragma_database_list" }, ctx("work", workPortal.id, "portal"))).toMatchObject({ error: expect.any(String) });

    // A Slack coworker with the same user id across profiles sees only the active profile.
    await log.record({ profile: "work", platform: "discord", kind: "message", channel: "C9", messageId: "9.0", userId: "other", text: "private lantern" });
    const workCoworker = await call({ query: "lantern" }, ctx("work", workSlack.id, "slack"));
    expect(workCoworker.results.map((r: any) => [r.channel, r.place_id])).toEqual([["slack", "C9"]]);
  });

  test("core searches chats with no integrations, and items an integration adds, edits and removes, per profile", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-core-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const log = new PlatformLog(store);
    const chat = await store.createSession({ source: "cli", chatId: "c1" });
    await store.appendMessage({ sessionId: chat.id, role: "user", content: "the heron plan", timestamp: 1_000 });
    await log.record({ profile: "default", platform: "slack", kind: "message", channel: "C1", messageId: "1.0", text: "heron in slack" });

    const ctx: ToolContext = { sessionId: chat.id, platform: "cli", profileName: "default", profileHome: home, cwd: home };
    const deps = { profileHome: home, env: {}, historyPath: path, sessions: store };
    const core = createCoreTools(deps);
    const notes = createCoreTools({ ...deps, contextPolicy: {
      sources: [{ name: "notes" }], description: "notes", reader: async () => ({ all: true }),
    } });
    cleanups.push(core.shutdown, notes.shutdown);
    const search = async (tools: typeof core, args: Record<string, unknown>) =>
      await tools.registry.call("search_context", args, ctx) as { results: { channel: string; snippet: string }[]; rows: unknown[][] };

    expect((await search(core, { query: "heron" })).results.map(r => r.channel)).toEqual(["chat"]);
    expect((await search(core, { sql: "SELECT COUNT(*) FROM platform_events" })).rows).toEqual([[0]]);

    const item = { source: "notes", channel: "inbox", id: "n1", text: "heron sighting", userName: "robin" };
    await Promise.all([log.putItem("default", item), log.putItem("default", item)]);
    await log.putItem("work", { ...item, text: "heron at work" });
    const found = await search(notes, { query: "heron" });
    expect(found.results.map(r => [r.channel, r.snippet.replaceAll(/<<|>>/g, "")]).toSorted()).toEqual([["chat", "the heron plan"], ["notes", "heron sighting"]]);
    expect(found.results.find(r => r.channel === "notes")).toMatchObject({ who: "robin", place_id: "inbox", link: "notes:inbox/n1" });
    expect((await search(notes, { sql: "SELECT channel, COUNT(*) FROM context GROUP BY channel ORDER BY channel" })).rows).toEqual([["chat", 1], ["notes", 1]]);

    // Putting it again replaces it; removing it takes it out, and it can come back.
    await log.putItem("default", { ...item, text: "nest confirmed" });
    expect((await search(notes, { sql: "SELECT text FROM context WHERE channel = 'notes'" })).rows).toEqual([["nest confirmed"]]);
    await log.removeItem("default", "notes", "inbox", "n1");
    expect((await search(notes, { sql: "SELECT COUNT(*) FROM context WHERE channel = 'notes'" })).rows).toEqual([[0]]);
    await log.putItem("default", item);
    expect((await search(notes, { sql: "SELECT text FROM context WHERE channel = 'notes'" })).rows).toEqual([["heron sighting"]]);

    // Removing never touches what a transport logged under the same address.
    await log.removeItem("default", "slack", "C1", "1.0");
    expect((await log.query("default", { platform: "slack" })).map((r) => r.text)).toEqual(["heron in slack"]);
    expect((await log.query("work", { platform: "notes" })).map((r) => r.text)).toEqual(["heron at work"]);
  });
});

test("Portal search follows chat sharing across handoffs, role changes and snapshot removal without exposing tool output or raw data", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-search-sharing-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  seedDocStore(home);
  const path = join(home, "state.db");
  const db = await openDatabase(path);
  cleanups.push(() => db.close());
  const store = new SessionStore(db);
  const built = createBuiltinTools({ profileHome: home, sessions: store, access: new AccessStore(store), historyPath: path });
  cleanups.push(built.shutdown);
  const chat = async (profileName: string, chatId: string) => {
    const row = await store.createSession({ profileName, chatId, source: "portal", userId: profileName === "research" ? "member" : null });
    await store.appendMessage({ sessionId: row.id, role: "user", content: `vintage ${chatId}` });
    return row;
  };
  const owner = await chat("default", "private");
  await store.setKv("portal:publish-default:default", "1");
  const shared = await chat("project", "shared");
  await store.setKv("portal:role:work", "user");
  const other = await store.createSession({ source: "portal", chatId: "notes", profileName: "work", userId: "member" });
  await store.appendMessage({ sessionId: other.id, role: "user", content: "vintage other" });
  await chat("default", "inbox");
  await store.setKv("portal:publish-default:default", "0");
  const next = (await store.handOff(shared.id))!;
  await store.appendMessage({ sessionId: next.id, role: "assistant", content: "vintage continuation" });
  await store.appendMessage({ sessionId: next.id, role: "tool", content: "vintage output" });
  await store.appendMessage({ sessionId: next.id, role: "user", content: "vintage process", sender: { type: "process", id: null } });
  await store.appendMessage({ sessionId: next.id, role: "user", content: "vintage hidden", displayKind: "handoff_hidden" });
  await store.setKv("portal:role:research", "user");
  const member = await chat("research", "mine");
  const legacy = await store.createSession({ profileName: "research", chatId: "old", source: "portal" });
  await store.appendMessage({ sessionId: legacy.id, role: "user", content: "vintage untagged" });
  const log = new PlatformLog(store);
  await log.record({ profile: "research", platform: "slack", kind: "message", channel: "C1", text: "vintage raw" });
  for (const [channel, type] of [["D1", "im"], ["C3", "mpim"]] as const) {
    await log.record({ platform: "slack", profile: "default", channel, kind: "message", messageId: "1.0", text: "vintage confidential", raw: { channel_type: type } });
  }
  const snapshot = `portal:shared-item:${JSON.stringify(["slack", "default", "C1", "1.0"])}`;
  await store.setKv(snapshot, JSON.stringify({ title: "Shared thread", text: "vintage excerpt", published_at: 1_000 }));
  const ctx = { sessionId: member.id, profileName: "research", restricted: true, platform: "portal", profileHome: home, cwd: home };
  const call = async (args: unknown, c: ToolContext = ctx) => await built.registry.call("search_context", args, c) as Record<string, any>;
  const snippets = async () => (await call({ query: "vintage" })).results.map((r: { snippet: string }) => r.snippet.replaceAll(/<<|>>/g, "")).toSorted();
  expect(await snippets()).toEqual(["vintage continuation", "vintage excerpt", "vintage mine", "vintage shared"]);
  const ownerCtx = { ...ctx, sessionId: owner.id, profileName: "default", restricted: false };
  const direct = await call({ query: "confidential" }, ownerCtx);
  expect(direct.results.map((hit: { place_id: string }) => hit.place_id).toSorted()).toEqual(["C3", "D1"]);
  expect((await call({ query: "mine" }, ownerCtx)).results).toMatchObject([{ place_id: member.id, who: "research" }]);
  await store.setKv(publicationKey(next), "0");
  await store.deleteKv(snapshot);
  expect(await snippets()).toEqual(["vintage mine"]);
  const doc = `portal:shared-item:${JSON.stringify(["doc", "default", "", "example"])}`;
  await store.setKv(doc, JSON.stringify({ title: "Shared doc", text: "vintage document", published_at: 2_000 }));
  expect((await call({ query: "vintage", channels: ["doc"] })).results).toMatchObject([{ channel: "doc", place: "Shared doc" }]);
  await store.deleteKv(doc);
  await store.setKv("portal:role:research", "admin");
  expect(await snippets()).toEqual(["vintage continuation", "vintage mine", "vintage other", "vintage private", "vintage shared", "vintage untagged"]);
  expect(await call({ sql: "SELECT * FROM messages" })).toMatchObject({ error: expect.any(String) });
  expect(await call({ doc_id: "gdrive:work:doc1" })).toMatchObject({ error: expect.any(String) });
  expect(await call({ query: "vintage" }, { ...ctx, platform: "slack" })).toMatchObject({ error: expect.any(String) });
  expect(await call({ query: "vintage" }, { ...ctx, sessionId: owner.id })).toMatchObject({ error: expect.any(String) });
  await store.setKv("portal:role:research", "user");
  expect(await snippets()).toEqual(["vintage mine"]);
  await store.setKv("portal:role:research", "revoked");
  expect(await call({ query: "vintage" })).toMatchObject({ error: expect.any(String) });
  await store.deleteKv("portal:role:research");
  expect(await call({ query: "vintage" })).toMatchObject({ error: expect.any(String) });
});
