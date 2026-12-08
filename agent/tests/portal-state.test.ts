import { Database as BunSqlite } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "../../shared/errors.ts";
import { openDatabase } from "../src/db/database.ts";
import { PortalStateStore, migratePortalStateFromSqlite } from "../src/db/portal-state.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

test("PortalStateStore persists and validates groups, thread metadata, model picks, and PR links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-state-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = await openDatabase(join(dir, "state.db"));
  cleanups.push(() => db.close());

  let now = 1_700_000_000;
  const state = new PortalStateStore(db, { clock: () => ++now });

  const g = await state.createGroup("Infra", null, "Keep deploys green");
  expect(g.name).toBe("Infra");
  await expect(state.createGroup("infra")).rejects.toThrow(BadRequestError);

  await state.setChatGroup("chat-1", g.id);
  expect(await state.groupChats(g.id)).toEqual(["chat-1"]);
  expect((await state.chatGroups()).get("chat-1")?.id).toBe(g.id);

  const meta = await state.setThreadMeta("chat-1", {
    task_state: "working",
    summary: "Deploying staging",
    links: [{ label: "PR #1", url: "https://github.com/org/repo/pull/1", kind: "pr" }],
  });
  expect(meta.task_state).toBe("working");
  expect((await state.threadMetaMap()).get("chat-1")?.summary).toBe("Deploying staging");
  await expect(state.setThreadMeta("chat-1", { task_state: "bogus" })).rejects.toThrow(BadRequestError);

  const picks = await state.putModelPreset({
    id: "fast",
    name: "Fast",
    icon: "zap",
    pick: { provider: "openai", model: "gpt-4o-mini", effort: "low", speed: "fast" },
  });
  expect(picks.presets).toHaveLength(1);
  expect((await state.findPreset("fast")).name).toBe("Fast");
  expect((await state.findPreset("FAST")).id).toBe("fast");

  const starred = await state.toggleModelFavorite({ provider: "openai", model: "gpt-4o-mini" });
  expect(starred.favorites).toHaveLength(1);
  expect((await state.toggleModelFavorite({ provider: "openai", model: "gpt-4o-mini" })).favorites).toHaveLength(0);

  await state.deleteGroup(g.id);
  expect(await state.groups()).toHaveLength(0);
  expect((await state.chatGroups()).size).toBe(0);
});

test("migratePortalStateFromSqlite copies legacy portal.db rows once and is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-migrate-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const legacy = new BunSqlite(join(dir, "portal.db"), { create: true });
  cleanups.push(() => legacy.close());
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chat_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', lead_session TEXT, created_at REAL NOT NULL);
    CREATE TABLE chat_group_members (chat TEXT PRIMARY KEY, group_id TEXT NOT NULL);
    CREATE TABLE chat_thread_meta (chat TEXT PRIMARY KEY, task_state TEXT, summary TEXT NOT NULL DEFAULT '', links_json TEXT NOT NULL DEFAULT '[]', updated_at REAL NOT NULL);
    CREATE TABLE session_prs (session TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', base TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open', linked_at REAL NOT NULL, PRIMARY KEY (session, repo, number));
  `);
  legacy.run("INSERT INTO chat_groups VALUES ('g1', 'Ops', 'teal', 'Keep it up', 'chat-a', 100)");
  legacy.run("INSERT INTO chat_group_members VALUES ('chat-a', 'g1')");
  legacy.run("INSERT INTO chat_thread_meta VALUES ('chat-a', 'working', 'Checking logs', '[]', 101)");
  legacy.run("INSERT INTO session_prs VALUES ('chat-a', 'QuillDev/nako', 99, 'https://github.com/QuillDev/nako/pull/99', 'Cleanup', 'main', 'develop', 'open', 102)");
  legacy.run("INSERT INTO meta VALUES ('model_presets', ?)", [JSON.stringify([{ id: "p1", name: "Daily", icon: "", pick: { provider: "openai", model: "gpt-5", effort: "", speed: "" } }])]);
  legacy.run("INSERT INTO meta VALUES ('model_presets:work', ?)", [JSON.stringify([{ id: "p2", name: "Work", icon: "", pick: { provider: "anthropic", model: "claude", effort: "", speed: "" } }])]);
  legacy.run("INSERT INTO meta VALUES ('model_favorites', ?)", [JSON.stringify([{ provider: "openai", model: "gpt-5" }])]);

  const db = await openDatabase(join(dir, "state.db"));
  cleanups.push(() => db.close());
  const state = new PortalStateStore(db);

  const first = await migratePortalStateFromSqlite(legacy, state);
  expect(first).toEqual({ migrated: true, groups: 1, members: 1, meta: 1, prs: 1, picks: 3 });

  const second = await migratePortalStateFromSqlite(legacy, state);
  expect(second).toEqual({ migrated: false, groups: 0, members: 0, meta: 0, prs: 0, picks: 0 });

  expect((await state.groups()).map((g) => g.name)).toEqual(["Ops"]);
  expect(await state.groupChats("g1")).toEqual(["chat-a"]);
  expect((await state.threadMetaMap()).get("chat-a")?.summary).toBe("Checking logs");
  expect((await state.sessionPrs("chat-a"))[0]?.number).toBe(99);
  expect((await state.modelPicks("default")).presets).toHaveLength(1);
  expect((await state.modelPicks("work")).presets).toHaveLength(1);
  expect((await state.modelPicks("default")).favorites).toHaveLength(1);
});
