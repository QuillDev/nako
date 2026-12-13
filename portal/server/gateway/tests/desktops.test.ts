import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { createDesktopTools } from "../tools/desktop.ts";
import { DesktopManager, reapDesktops } from "../desktops/manager.ts";
import { chatLiveness } from "../desktops/reaper.ts";
import { checkDesktopDeps } from "../desktops/setup.ts";

// These run real Xvfb/Chrome desktops as systemd user units under a test-only unit prefix and port range.
const root = mkdtempSync(join(tmpdir(), "nako-desktops-test-"));
const prefix = `nako-dt${process.pid}`;
const manager = new DesktopManager({ root, unit_prefix: prefix, display_base: 700, port_base: 27000, max_slots: 10, idle_minutes: 30 }, root);
const ready = (await checkDesktopDeps(manager)).filter((c) => !c.name.startsWith("screenshots")).every((c) => c.ok);
const cdpUp = (port: number) => fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false);

const tools = new ToolRegistry();
tools.registerAll(createDesktopTools({ profileHome: root, rootHome: root, config: () => ({ desktops: manager.config }) }));
const desktop = (sessionId: string, name: string, action: string, labels = {}) =>
  tools.call("desktop", { action, name, ...labels }, { sessionId, profileHome: root, profileName: "default", cwd: root });

afterAll(async () => {
  for (const d of manager.list()) {
    await manager.purge(d.name).catch(() => undefined);
  }
  for (const f of ["", "-xvfb", "-session", "-chrome", "-vnc", "-novnc"]) rmSync(join(manager.unitDir, `${prefix}${f}@.${f ? "service" : "target"}`), { force: true });
  Bun.spawnSync(["systemctl", "--user", "daemon-reload"]);
  rmSync(root, { recursive: true, force: true });
});

describe.if(ready)("desktops", () => {
  test("a chat's desktop comes up on a stale display slot, is stopped when idle and purged when its chat is archived", async () => {
    // A dead Xvfb left display :701's socket and lock behind (lock names a pid that no longer runs).
    const dead = Bun.spawnSync(["python3", "-c", "import socket;s=socket.socket(socket.AF_UNIX);s.bind('/tmp/.X11-unix/X701')"]);
    expect(dead.exitCode).toBe(0);
    writeFileSync("/tmp/.X701-lock", "999999999\n");

    const db = await openDatabase(":memory:");
    const store = new SessionStore(db);
    const chat = await store.createSession({ source: "portal", chatId: "c1", profileName: "default" });

    const desk = await manager.open("work", chat.id);
    expect(desk.display).toBe(701);
    expect(desk.state).toBe("running");
    expect(await cdpUp(desk.cdpPort)).toBe(true);
    expect((await fetch(`http://127.0.0.1:${desk.viewerPort}/vnc.html`)).ok).toBe(true);
    expect(await desktop("other", "work", "release")).toMatchObject({ error: expect.stringContaining("another chat") });
    expect(await desktop(chat.id, "work", "open", { task: "Recurring" })).toHaveProperty("error");
    expect(manager.read("work")?.owner).toBe(chat.id);

    const chats = chatLiveness(store);
    // Recently used: nothing happens.
    expect(await reapDesktops(manager, chats)).toEqual({ stopped: [], purged: [] });
    // An hour later with no use, past the 30 minute limit: stopped, profile kept.
    expect(await reapDesktops(manager, chats, Date.now() / 1000 + 3600)).toEqual({ stopped: ["work"], purged: [] });
    expect((await manager.status(manager.read("work")!)).state).toBe("stopped");
    expect(await cdpUp(desk.cdpPort)).toBe(false);
    expect(existsSync(join(root, "work"))).toBe(true);

    // The chat is archived: the desktop is deleted.
    await store.setArchived(chat.id, true);
    expect(await reapDesktops(manager, chats)).toEqual({ stopped: [], purged: ["work"] });
    expect(manager.read("work")).toBeNull();
    await db.close();
  }, 90_000);

  test("a recurring task keeps its desktop and stack across runs, even after the first chat is gone", async () => {
    const labels = { task: "Weekly reports", stack: "shop-pr-42" };
    expect(await desktop("first", "reports", "open", labels)).toMatchObject({ state: "running", owner: null, ...labels });
    expect(await desktop("first", "reports", "release")).toHaveProperty("error");
    expect(await desktop("first", "reports", "stop")).toEqual({ stopped: "reports" });
    await reapDesktops(manager, { live: async () => null, lastActivity: async () => null });

    expect(await desktop("next", "reports", "open", { task: "Other" })).toHaveProperty("error");
    expect(await desktop("next", "reports", "open", { stack: "other" })).toHaveProperty("error");
    expect(await desktop("next", "reports", "info")).toMatchObject({ state: "stopped", ...labels });
    expect(await desktop("next", "reports", "open")).toMatchObject({ state: "running", owner: null, ...labels });
    await manager.purge("reports");
  }, 90_000);

  test("desktops nobody owns are never reaped, and can still be purged explicitly", async () => {
    const db = await openDatabase(":memory:");
    const store = new SessionStore(db);
    await manager.open("loose", null);

    expect(await reapDesktops(manager, chatLiveness(store), Date.now() / 1000 + 86_400)).toEqual({ stopped: [], purged: [] });
    expect((await manager.status(manager.read("loose")!)).state).toBe("running");
    await manager.purge("loose");
    expect(manager.read("loose")).toBeNull();
    await db.close();
  }, 90_000);
});
