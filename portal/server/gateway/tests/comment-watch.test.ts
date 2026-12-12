import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureProfileDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { DriveComment } from "../docs/google.ts";
import { SHEET_MIME } from "../docs/google.ts";
import type { ModuleContext } from "../modules/api.ts";
import { createDriveComments } from "../modules/drive_comments/index.ts";
import { checkFiles, type CommentBackend, WatchedFiles } from "../modules/drive_comments/watch.ts";
import { ModuleHost } from "../modules/host.ts";
import { seedDriveModules } from "../modules/seed.ts";
import { NakoRuntime } from "../runtime.ts";

const FILE = "1XyNjqM7wggwMBzRTMUxj0L7EHCPWdQzx5NgLwWGUcMw";

/** The module over a fake Drive file that already has `existing` comments when watching starts, with a home thread whose messages are read back from the database. */
async function world(existing: DriveComment[] = []) {
  const rootHome = mkdtempSync(join(tmpdir(), "nako-comment-watch-"));
  ensureProfileDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  const { store } = runtime;
  const home = await store.createSession({ source: "portal", chatId: "homechat", title: "home" });
  const clock = { now: Date.now() };
  const comments: DriveComment[] = structuredClone(existing);
  const inbox: string[] = [];
  const drive = { failSend: false, loseAck: false, failNotify: false, failBackend: false };
  const backend: CommentBackend = {
    getFileMeta: async (id) => ({ id, name: "Financials", mimeType: SHEET_MIME }),
    listComments: async () => structuredClone(comments),
    accountEmail: async () => "nako@example.com",
  };
  const source = () => {
    if (drive.failBackend) throw new Error("token file is unreadable");
    return backend;
  };
  const module = createDriveComments(source);
  const got: { ctx?: ModuleContext } = {};
  const host = new ModuleHost({
    runtime,
    modules: [{ ...module, start: (ctx) => { got.ctx = ctx; return module.start(ctx); } }],
    portal: async (_method, path, body) => {
      if (drive.failSend) throw new Error("portal is down");
      const session = /^\/sessions\/(.+)\/messages$/.exec(path)![1]!;
      await store.appendMessage({ sessionId: session, role: "user", content: (body as { text: string }).text });
      if (drive.loseAck) throw new Error("connection reset after delivery");
      return {};
    },
    judge: async (_profile, { text }) => ({ respond: !/thanks/i.test(text), reason: "test judge" }),
    post: async () => {},
    notify: async (_profile, text) => {
      if (drive.failNotify) throw new Error("inbox is down");
      inbox.push(text);
    },
    now: () => clock.now,
  });
  host.start();
  await host.set("default", "drive_comments", { enabled: true });
  const ctx = got.ctx!;
  const watched = new WatchedFiles(ctx);
  const tick = () => checkFiles(ctx, source);
  await watched.add({ id: FILE, name: "Financials", mime_type: SHEET_MIME, home: home.id });
  await tick();
  const homeMessages = async () => (await store.getMessages(home.id)).map((m) => m.content ?? "");
  return { runtime, host, watched, tick, store, home, clock, comments, inbox, drive, homeMessages };
}

test("an ask for nako reaches the home thread once, and notes or comments without nako never do", async () => {
  const w = await world();
  w.comments.push(
    { id: "c1", author: { displayName: "Kalen" }, content: "nako can you check row 12?", createdTime: "2026-12-10T00:00:00Z", replies: [] },
    { id: "c2", author: { displayName: "Kalen" }, content: "fix this later", createdTime: "2026-12-10T00:00:00Z", replies: [] },
    { id: "c3", author: { displayName: "Kalen" }, content: "nako thanks!", createdTime: "2026-12-10T00:00:00Z", replies: [] },
  );

  await w.tick();
  await w.tick();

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
  await w.tick();

  w.comments[0]!.replies!.push({ id: "r2", author: { displayName: "Kalen" }, content: "which month?", createdTime: "t" });
  await w.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("which month?");
  expect(sent[1]).not.toContain("new comment c1");
});

test("a send that fails is retried and lands once", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako please add a total", createdTime: "t", replies: [] });

  w.drive.failSend = true;
  await w.tick();
  expect(await w.homeMessages()).toHaveLength(0);

  w.drive.failSend = false;
  await w.host.flush();
  await w.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("please add a total");
});

test("a send the home thread got, but whose answer was lost, isn't sent again", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako please add a total", createdTime: "t", replies: [] });

  w.drive.loseAck = true;
  await w.tick();
  w.drive.loseAck = false;
  await w.host.flush();
  await w.tick();

  expect(await w.homeMessages()).toHaveLength(1);
});

test("the inbox hears about each new or edited nako reply with a link to its comment", async () => {
  const w = await world([{ id: "c1", author: { displayName: "Kalen" }, content: "a note", createdTime: "t", replies: [
    { id: "r0", author: { displayName: "Robert", me: true }, content: "nako here: old reply", createdTime: "2020-01-01T00:00:00Z" },
    { id: "early", author: { displayName: "Robert", me: true }, content: "nako here: reply before the first check", createdTime: "2999-01-01T00:00:00Z" },
  ] }]);
  await w.tick();
  expect(w.inbox).toHaveLength(1);
  expect(w.inbox[0]).toContain("reply before the first check");

  w.comments[0]!.replies!.push({ id: "r1", author: { displayName: "Robert", me: true }, content: "nako here: fixed the total", createdTime: "t" });
  await w.tick();
  w.comments[0]!.replies![2]!.content = "nako here: fixed the total and the tax line";
  await w.tick();
  await w.tick();

  expect(w.inbox).toHaveLength(3);
  expect(w.inbox[1]).toContain("nako here: fixed the total");
  expect(w.inbox[1]).toContain(`https://docs.google.com/spreadsheets/d/${FILE}/edit?disco=c1`);
  expect(w.inbox[2]).toContain("fixed the total and the tax line");
});

test("an inbox ping that fails is sent on the next check, once", async () => {
  const w = await world();
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "a note", createdTime: "t", replies: [] });
  await w.tick();

  w.comments[0]!.replies!.push({ id: "r1", author: { displayName: "Robert", me: true }, content: "nako here: added it", createdTime: "t" });
  w.drive.failNotify = true;
  await w.tick();
  w.drive.failNotify = false;
  await w.tick();
  await w.tick();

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
  await w.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("new comment late by Kalen");
  expect(sent[0]).toContain("new reply late-reply on comment old");
  expect(sent[0]).not.toContain("new comment old");
  expect(sent[1]).toContain("row 9");
});

test("an ask the home thread can't take for an hour goes to the inbox", async () => {
  const w = await world();
  w.drive.failSend = true;
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako please add a total", createdTime: "t", replies: [] });
  await w.tick();
  expect(w.inbox).toHaveLength(0);

  w.clock.now += 61 * 60_000;
  await w.host.flush();
  await w.host.flush();

  expect(w.inbox).toHaveLength(1);
  expect(w.inbox[0]).toContain("please add a total");
});

test("a check that can't read its list doesn't stop the next one", async () => {
  const w = await world();
  const getKv = w.store.getKv.bind(w.store);
  w.store.getKv = async () => { throw new Error("database is locked"); };
  await w.tick().catch(() => undefined);
  w.store.getKv = getKv;

  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako check row 4", createdTime: "t", replies: [] });
  await w.tick();

  expect(await w.homeMessages()).toHaveLength(1);
});

test("files added or removed at the same moment all keep their change", async () => {
  const w = await world();
  const a = "1SUioOXEZqQZfQf8Bp4hIeCY1iSlL_aMd-HhIDUXfGA8";
  const b = "1g53Ep-yuhSMNym3bq7WL1zo_HDSSIcAYvfCnOXkxBAw";
  await Promise.all([
    w.watched.add({ id: a, name: "Supporting tabs", mime_type: SHEET_MIME, home: w.home.id }),
    w.watched.add({ id: b, name: "NZXT review", mime_type: SHEET_MIME, home: w.home.id }),
    w.watched.remove(FILE),
    w.tick(),
  ]);

  expect((await w.watched.list()).map((f) => f.id).toSorted()).toEqual([b, a].toSorted());
});

test("a Drive sign-in that fails to load shows as the file's last error, and the next check still runs", async () => {
  const w = await world();
  w.drive.failBackend = true;
  await w.tick();
  expect((await w.watched.list())[0]!.error).toContain("token file is unreadable");

  w.drive.failBackend = false;
  w.comments.push({ id: "c1", author: { displayName: "Kalen" }, content: "nako check row 4", createdTime: "t", replies: [] });
  await w.tick();

  expect(await w.homeMessages()).toHaveLength(1);
  expect((await w.watched.list())[0]!.error).toBeNull();
});

test("a file removed and added again doesn't send what came in while it wasn't watched", async () => {
  const w = await world();
  await w.watched.remove(FILE);
  w.comments.push({ id: "c2", author: { displayName: "Kalen" }, content: "nako while unwatched", createdTime: "2020-01-01T00:00:00Z", replies: [] });
  await w.watched.add({ id: FILE, name: "Financials", mime_type: SHEET_MIME, home: w.home.id });
  await w.tick();
  w.comments.push({ id: "c3", author: { displayName: "Kalen" }, content: "nako after re-adding", createdTime: "t", replies: [] });
  await w.tick();

  const sent = await w.homeMessages();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("after re-adding");
});

test("a profile that used Drive before the modules keeps both on, its watched files come along, and turning one off sticks", async () => {
  const w = await world();
  await w.runtime.config.set("default", { docs: { sync_interval_seconds: 300, alert_target: "slack:D123" } });
  await w.store.setKv("comment_watch:default:files", JSON.stringify([{ id: FILE, name: "Old sheet", mime_type: SHEET_MIME, home: w.home.id, added_at: 1 }]));
  mkdirSync(join(w.runtime.profileHome("default"), "doc-store"), { recursive: true });
  writeFileSync(join(w.runtime.profileHome("default"), "doc-store", "index.sqlite"), "");

  await seedDriveModules(w.runtime);
  const { modules } = await w.runtime.config.get("default");
  expect(modules).toEqual({ drive_comments: { enabled: true, settings: {} }, drive_sync: { enabled: true, settings: { interval_seconds: 300, alert_target: "slack:D123" } } });
  expect(await w.host.call("default", "drive_comments", "list")).toMatchObject([{ id: FILE, name: "Old sheet", home: w.home.id }]);

  await w.host.set("default", "drive_comments", { enabled: false });
  await seedDriveModules(w.runtime);
  expect((await w.runtime.config.get("default")).modules?.drive_comments?.enabled).toBe(false);
  await expect(w.host.call("default", "drive_comments", "list")).rejects.toThrow("is off");
});

test("a profile that never used Drive gets neither module", async () => {
  const w = await world();
  await w.watched.remove(FILE);
  await w.runtime.config.set("default", {});
  await seedDriveModules(w.runtime);
  expect((await w.runtime.config.get("default")).modules).toBeUndefined();
});

test("a profile with combined sync keeps its ERP settings separately and can turn off Drive alone", async () => {
  const { runtime, store } = await world();
  await store.setKv("drive-modules-seeded:default", "1");
  const shared = { interval_seconds: 300, alert_target: "portal:inbox" };
  const settings = { ...shared, erp_server: "example", erp_api_url: "https://example.org" };
  await runtime.config.set("default", { modules: { drive_sync: { enabled: true, settings } } });
  await seedDriveModules(runtime);
  const { modules } = await runtime.config.get("default");
  expect(modules?.drive_sync?.settings).toEqual(shared);
  expect(modules?.erp_sync).toEqual({ enabled: true, settings });

  await runtime.config.update("default", (draft) => { draft.modules!.drive_sync!.enabled = false; });
  await seedDriveModules(runtime);
  const updated = await runtime.config.get("default");
  expect(updated.modules?.drive_sync?.enabled).toBe(false);
  expect(updated.modules?.erp_sync?.enabled).toBe(true);
});
