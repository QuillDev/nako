import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { CommentWatchService, type CommentWatchBackend } from "../src/docs/comment-watch.ts";
import type { DriveComment } from "../src/docs/google.ts";
import { SHEET_MIME } from "../src/docs/google.ts";

const FILE = "1XyNjqM7wggwMBzRTMUxj0L7EHCPWdQzx5NgLwWGUcMw";

/** A watcher over a fake Drive file that already has `existing` comments when watching starts, with a home thread whose messages are read back from the database. */
async function world(existing: DriveComment[] = []) {
  const store = new SessionStore(await openDatabase(":memory:"));
  const home = await store.createSession({ source: "portal", chatId: "homechat", title: "home" });
  const refusing = new Set<string>();
  const comments: DriveComment[] = structuredClone(existing);
  const inbox: string[] = [];
  const drive = { failSend: false, loseAck: false, failNotify: false, failBackend: false };
  const backend: CommentWatchBackend = {
    getFileMeta: async (id) => ({ id, name: "Financials", mimeType: SHEET_MIME }),
    listComments: async () => structuredClone(comments),
    accountEmail: async () => "nako@example.com",
  };
  const watcher = new CommentWatchService({
    profile: "default",
    profileHome: mkdtempSync(join(tmpdir(), "nako-comment-watch-")),
    store,
    backend: () => {
      if (drive.failBackend) throw new Error("token file is unreadable");
      return backend;
    },
    judge: async ({ text }) => ({ respond: !/thanks/i.test(text), reason: "test judge" }),
    sendToThread: async (session, text) => {
      if (drive.failSend || refusing.has(session)) throw new Error("portal is down");
      await store.appendMessage({ sessionId: session, role: "user", content: text });
      if (drive.loseAck) throw new Error("connection reset after delivery");
    },
    notify: async (text) => {
      if (drive.failNotify) throw new Error("inbox is down");
      inbox.push(text);
    },
  });
  await watcher.watched.add({ id: FILE, name: "Financials", mime_type: SHEET_MIME, home: home.id });
  await watcher.tick();
  const homeMessages = async () => (await store.getMessages(home.id)).map((m) => m.content ?? "");
  const messagesOf = async (session: string) => (await store.getMessages(session)).map((m) => m.content ?? "");
  return { watcher, store, home, refusing, comments, inbox, drive, homeMessages, messagesOf };
}

test("an ask for nako reaches the home thread once, and notes or comments without nako never do", async () => {
  const w = await world();
  w.comments.push(
    { id: "c1", author: { displayName: "Kalen" }, content: "nako can you check row 12?", createdTime: "2026-12-10T00:00:00Z", replies: [] },
    { id: "c2", author: { displayName: "Kalen" }, content: "fix this later", createdTime: "2026-12-10T00:00:00Z", replies: [] },
    { id: "c3", author: { displayName: "Kalen" }, content: "nako thanks!", createdTime: "2026-12-10T00:00:00Z", replies: [] },
  );

  await w.watcher.tick();
  await w.watcher.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("can you check row 12?");
  expect(sent[0]).not.toContain("fix this later");
  expect(sent[0]).not.toContain("nako thanks");
});

test("a follow-up in a thread nako replied in reaches the home thread without naming nako", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako what is this?", createdTime: "t", replies: [
    { id: "r1", author: { displayName: "Robert", me: true }, content: "nako here: it's rent", createdTime: "t" },
  ] });
  await w.watcher.tick();

  w.comments[0]!.replies!.push({ id: "r2", author: { displayName: "Kalen" }, content: "which month?", createdTime: "t" });
  await w.watcher.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("which month?");
});

test("a send that fails is retried on the next check and lands once", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako please add a total", createdTime: "t", replies: [] });

  w.drive.failSend = true;
  await w.watcher.tick();
  expect(await w.homeMessages()).toHaveLength(0);
  expect((await w.watcher.watched.list())[0]!.error).toContain("portal is down");

  w.drive.failSend = false;
  await w.watcher.tick();
  await w.watcher.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("please add a total");
  expect((await w.watcher.watched.list())[0]!.error).toBeNull();
});

test("a send the home thread got, but whose answer was lost, isn't sent again", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako please add a total", createdTime: "t", replies: [] });

  w.drive.loseAck = true;
  await w.watcher.tick();
  w.drive.loseAck = false;
  await w.watcher.tick();

  expect(await w.homeMessages()).toHaveLength(1);
  expect((await w.watcher.watched.list())[0]!.error).toBeNull();
});

test("the inbox hears about each new or edited nako reply with a link to its comment", async () => {
  const w = await world([{ id: "c1", author: { displayName: "Kalen" }, content: "a note", createdTime: "t", replies: [
    { id: "r0", author: { displayName: "Robert", me: true }, content: "nako here: old reply", createdTime: "2020-01-01T00:00:00Z" },
    { id: "early", author: { displayName: "Robert", me: true }, content: "nako here: reply before the first check", createdTime: "2999-01-01T00:00:00Z" },
  ] }]);
  await w.watcher.tick();
  expect(w.inbox).toHaveLength(1);
  expect(w.inbox[0]).toContain("reply before the first check");

  w.comments[0]!.replies!.push({ id: "r1", author: { displayName: "Robert", me: true }, content: "nako here: fixed the total", createdTime: "t" });
  await w.watcher.tick();
  w.comments[0]!.replies![2]!.content = "nako here: fixed the total and the tax line";
  await w.watcher.tick();
  await w.watcher.tick();

  expect(w.inbox).toHaveLength(3);
  expect(w.inbox[1]).toContain("nako here: fixed the total");
  expect(w.inbox[1]).toContain(`https://docs.google.com/spreadsheets/d/${FILE}/edit?disco=c1`);
  expect(w.inbox[2]).toContain("fixed the total and the tax line");
});

test("an inbox ping that fails is sent on the next check, once", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "a note", createdTime: "t", replies: [] });
  await w.watcher.tick();

  w.comments[0]!.replies!.push({ id: "r1", author: { displayName: "Robert", me: true }, content: "nako here: added it", createdTime: "t" });
  w.drive.failNotify = true;
  await w.watcher.tick();
  w.drive.failNotify = false;
  await w.watcher.tick();
  await w.watcher.tick();

  expect(w.inbox).toHaveLength(1);
  expect(w.inbox[0]).toContain("nako here: added it");
});

test("comments older than the watch aren't sent, and ones made before its first check are", async () => {
  const w = await world([
    { id: "old", author: { displayName: "Kalen" }, content: "nako check row 3", createdTime: "2020-01-01T00:00:00Z", replies: [
      { id: "late-reply", author: { displayName: "Kalen" }, content: "nako check row 6", createdTime: "2999-01-01T00:00:00Z" },
    ] },
    { id: "late", author: { displayName: "Kalen" }, content: "nako check row 5", createdTime: "2999-01-01T00:00:00Z", replies: [] },
  ]);

  w.comments.push({ id: "new", author: { displayName: "Kalen" }, content: "nako check row 9", createdTime: "t", replies: [] });
  await w.watcher.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("new comment late by Kalen");
  expect(sent[0]).toContain("new reply late-reply on comment old");
  expect(sent[0]).not.toContain("new comment old");
  expect(sent[1]).toContain("row 9");
});

test("a pending ask goes to the file's new home thread when its old one can't take it", async () => {
  const w = await world();
  w.refusing.add(w.home.id);
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako please add a total", createdTime: "t", replies: [] });
  await w.watcher.tick();

  const next = await w.store.createSession({ source: "portal", chatId: "nextchat", title: "next" });
  await w.watcher.watched.add({ id: FILE, name: "Financials", mime_type: SHEET_MIME, home: next.id });
  w.comments.push({ id: "c2", author: { displayName: "Kalen" }, content: "nako and the tax line", createdTime: "t", replies: [] });
  await w.watcher.tick();
  await w.watcher.tick();

  const sent = await w.messagesOf(next.id);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("please add a total");
  expect(sent[1]).toContain("and the tax line");
  expect((await w.watcher.watched.list())[0]!.error).toBeNull();
});

test("a check that can't read its list doesn't stop the next one", async () => {
  const w = await world();
  const getKv = w.store.getKv.bind(w.store);
  w.store.getKv = async () => { throw new Error("database is locked"); };
  await w.watcher.tick();
  w.store.getKv = getKv;

  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako check row 4", createdTime: "t", replies: [] });
  await w.watcher.tick();

  expect(await w.homeMessages()).toHaveLength(1);
});

test("files added or removed at the same moment all keep their change", async () => {
  const w = await world();
  const a = "1SUioOXEZqQZfQf8Bp4hIeCY1iSlL_aMd-HhIDUXfGA8";
  const b = "1g53Ep-yuhSMNym3bq7WL1zo_HDSSIcAYvfCnOXkxBAw";
  await Promise.all([
    w.watcher.watched.add({ id: a, name: "Supporting tabs", mime_type: SHEET_MIME, home: w.home.id }),
    w.watcher.watched.add({ id: b, name: "NZXT review", mime_type: SHEET_MIME, home: w.home.id }),
    w.watcher.watched.remove(FILE),
    w.watcher.tick(),
  ]);

  expect((await w.watcher.watched.list()).map((f) => f.id).toSorted()).toEqual([b, a].toSorted());
});

test("a Drive sign-in that fails to load shows as the file's last error, and the next check still runs", async () => {
  const w = await world();
  w.drive.failBackend = true;
  await w.watcher.tick();
  expect((await w.watcher.watched.list())[0]!.error).toContain("token file is unreadable");

  w.drive.failBackend = false;
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako check row 4", createdTime: "t", replies: [] });
  await w.watcher.tick();

  expect(await w.homeMessages()).toHaveLength(1);
  expect((await w.watcher.watched.list())[0]!.error).toBeNull();
});

test("a file removed and added again doesn't send what came in while it wasn't watched", async () => {
  const w = await world();
  w.refusing.add(w.home.id);
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako pending ask", createdTime: "t", replies: [] });
  await w.watcher.tick();
  w.refusing.delete(w.home.id);

  await w.watcher.watched.remove(FILE);
  w.comments.push({ id: "c2", author: { displayName: "Kalen" }, content: "nako while unwatched", createdTime: "t", replies: [] });
  await w.watcher.watched.add({ id: FILE, name: "Financials", mime_type: SHEET_MIME, home: w.home.id });
  await w.watcher.tick();
  w.comments.push({ id: "c3", author: { displayName: "Kalen" }, content: "nako after re-adding", createdTime: "t", replies: [] });
  await w.watcher.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("after re-adding");
});
