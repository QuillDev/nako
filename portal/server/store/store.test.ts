import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "../errors.ts";
import { Store } from "./store.ts";

function makeStore(now = 1_700_000_000) {
  let time = now;
  const dir = mkdtempSync(join(tmpdir(), "nako-store-test-"));
  const store = new Store(join(dir, "portal.db"), { clock: () => time });
  return {
    dir,
    store,
    advance(seconds: number) { time += seconds; },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("passkeys, logins, setup links, and revocation work end to end", () => {
  const ctx = makeStore();
  try {
    const { store } = ctx;
    expect(store.hasCredentials()).toBe(false);
    const setup = store.newSetupLink();
    expect(store.setupLinkValid(setup)).toBe(true);
    expect(store.useSetupLink(setup)).toBe(true);
    expect(store.useSetupLink(setup)).toBe(false);

    const credId = new Uint8Array([1, 2, 3, 4]);
    store.addCredential(credId, new Uint8Array([9, 8]), 0, "Laptop");
    expect(store.hasCredentials()).toBe(true);
    expect(store.credential(credId)?.label).toBe("Laptop");

    const token = store.startLogin(credId);
    expect(store.login(token)).toEqual(credId);
    store.endLogin(token);
    expect(store.login(token)).toBeNull();

    const token2 = store.startLogin(credId);
    store.removeCredential(credId);
    expect(store.login(token2)).toBeNull();
  } finally {
    ctx.cleanup();
  }
});

test("chat groups, membership, thread metadata, and model picks persist and validate", () => {
  const ctx = makeStore();
  try {
    const { store } = ctx;
    const g = store.createGroup("Infra", null, "Keep deploys green");
    expect(g.name).toBe("Infra");
    expect(() => store.createGroup("infra")).toThrow(BadRequestError);

    store.setChatGroup("chat-1", g.id);
    expect(store.groupChats(g.id)).toEqual(["chat-1"]);
    expect(store.chatGroups().get("chat-1")?.id).toBe(g.id);

    const meta = store.setThreadMeta("chat-1", {
      task_state: "working",
      summary: "Deploying staging",
      links: [{ label: "PR #1", url: "https://github.com/org/repo/pull/1", kind: "pr" }],
    });
    expect(meta.task_state).toBe("working");
    expect(store.threadMetaMap().get("chat-1")?.summary).toBe("Deploying staging");
    expect(() => store.setThreadMeta("chat-1", { task_state: "bogus" })).toThrow(BadRequestError);

    const picks = store.putModelPreset({
      id: "fast",
      name: "Fast",
      icon: "zap",
      pick: { provider: "openai", model: "gpt-4o-mini", effort: "low", speed: "fast" },
    });
    expect(picks.presets).toHaveLength(1);
    expect(store.findPreset("fast").name).toBe("Fast");
    expect(store.findPreset("FAST").id).toBe("fast");

    const starred = store.toggleModelFavorite({ provider: "openai", model: "gpt-4o-mini" });
    expect(starred.favorites).toHaveLength(1);
    expect(store.toggleModelFavorite({ provider: "openai", model: "gpt-4o-mini" }).favorites).toHaveLength(0);

    store.deleteGroup(g.id);
    expect(store.groups()).toHaveLength(0);
    expect(store.chatGroups().size).toBe(0);
  } finally {
    ctx.cleanup();
  }
});

test("two concurrent Store instances writing one portal.db lose nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-store-wal-"));
  const dbPath = join(dir, "portal.db");
  const a = new Store(dbPath);
  const b = new Store(dbPath);
  try {
    await Promise.all([
      Promise.resolve().then(() => { for (let i = 0; i < 40; i++) a.deliver("inbox", `a-${i}`); }),
      Promise.resolve().then(() => { for (let i = 0; i < 40; i++) b.deliver("inbox", `b-${i}`); }),
    ]);
    expect(a.inbox(200)).toHaveLength(80);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
