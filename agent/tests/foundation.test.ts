import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import { ensureProfileDirs, getProfileHome, listProfiles, parseEnvFile } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { SkillsStore } from "../src/skills/store.ts";
import { Fernet, generateFernetKey } from "../src/vault/fernet.ts";
import { SecretsVault } from "../src/vault/vault.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionStore on Kysely (SQLite)", () => {
  test("creates sessions, appends messages, searches via FTS5, and records usage", async () => {
    const appDb = await openDatabase(":memory:");
    try {
      const store = new SessionStore(appDb);
      const sess = await store.createSession({
        source: "portal",
        chatId: "chat-abc",
        title: "Build bun backend",
        profileName: "default",
      });
      await store.appendMessage({
        sessionId: sess.id,
        role: "user",
        content: "Let us migrate everything to Kysely and Zod",
      });
      await store.appendMessage({
        sessionId: sess.id,
        role: "assistant",
        content: "Kysely works across SQLite and Postgres cleanly.",
      });
      await store.recordUsage({
        sessionId: sess.id,
        model: "claude-opus-4-6",
        provider: "anthropic",
        inputTokens: 1200,
        outputTokens: 350,
        cacheReadTokens: 800,
      });

      const found = await store.findByChatId("portal", "chat-abc");
      expect(found?.id).toBe(sess.id);
      expect(found?.message_count).toBe(2);
      expect(found?.input_tokens).toBe(1200);

      const hits = await store.searchMessages("Kysely Postgres");
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0]?.sessionId).toBe(sess.id);

      await store.setArchived(sess.id, true);
      expect((await store.listSessions({ source: "portal" })).length).toBe(0);
      expect((await store.listSessions({ source: "portal", archived: true })).length).toBe(1);
    } finally {
      await appDb.close();
    }
  });
});

const pgTestUrl = process.env.NAKO_TEST_POSTGRES_URL;
for (const [engine, url] of [["SQLite", ":memory:"], ["Postgres", pgTestUrl]] as const) {
  test.skipIf(!url)(`concurrent Claude account claims on ${engine} preserve an eligible winner`, async () => {
    const db = await openDatabase(url!);
    try {
      const store = new SessionStore(db);
      const key = `claude_account:${crypto.randomUUID()}`;
      const [a, b] = await Promise.all([
        store.claimClaudeAccount(key, "A", ["A", "B"]), store.claimClaudeAccount(key, "B", ["B", "A"]),
      ]);
      expect(a).toBe(b);
      expect(await store.claimClaudeAccount(key, "C", ["C"])).toBe("C");
    } finally {
      await db.close();
    }
  });

  test.skipIf(!url)(`rolling Portal cache rates on ${engine}`, async () => {
    const db = await openDatabase(url!);
    try {
      const store = new SessionStore(db);
      const profile = `cache-${crypto.randomUUID()}`;
      const first = await store.createSession({ source: "portal", profileName: profile });
      const second = await store.createSession({ source: "portal", profileName: profile });
      const slack = await store.createSession({ source: "slack", profileName: profile });
      const other = await store.createSession({ source: "portal", profileName: profile + "-other" });
      const record = (sessionId: string, provider: string, inputTokens: number, cacheReadTokens?: number) =>
        store.recordUsage({ sessionId, provider, model: "test", inputTokens, cacheReadTokens, outputTokens: 0 });
      await record(first.id, "cold", 20, 0);
      await record(first.id, "mixed", 100, 100);
      await record(second.id, "mixed", 300, 0);
      await record(slack.id, "mixed", 300, 300);
      await record(other.id, "mixed", 300, 300);
      await record(first.id, "unreported", 40);
      await record(first.id, "empty", 0, 0);
      await record(first.id, "expired", 300, 300);
      await db.db.updateTable("portal_cache_usage").set({ recorded_at: Date.now() / 1000 - 21601 })
        .where("profile_name", "=", profile).where("provider", "=", "expired").execute();
      expect((await store.portalCacheRates(profile)).toSorted((a, b) => a.provider.localeCompare(b.provider)))
        .toEqual([{ provider: "cold", rate: 0 }, { provider: "mixed", rate: 0.25 }]);
      expect(await store.portalCacheRates(profile + "-other")).toEqual([{ provider: "mixed", rate: 1 }]);
    } finally {
      await db.close();
    }
  });
}

describe.skipIf(!pgTestUrl)("SessionStore on Kysely (Postgres)", () => {
  test("runs session CRUD, usage, and full-text search on Postgres", async () => {
    const appDb = await openDatabase(pgTestUrl!);
    try {
      const store = new SessionStore(appDb);
      const sess = await store.createSession({
        source: "portal",
        chatId: `pg-${Date.now()}`,
        title: "Postgres smoke test",
      });
      await store.appendMessage({
        sessionId: sess.id,
        role: "user",
        content: "Verifying Postgres tsvector search works natively",
      });
      const hits = await store.searchMessages("tsvector natively");
      expect(hits.some((h) => h.sessionId === sess.id)).toBe(true);
    } finally {
      await appDb.close();
    }
  });
});

describe("Fernet + SecretsVault", () => {
  test("encrypts, decrypts, rejects tampered tokens, and redacts secret values", () => {
    const key = generateFernetKey();
    const f = new Fernet(key);
    const token = f.encrypt("super-secret-api-token-123");
    expect(f.decrypt(token).toString("utf8")).toBe("super-secret-api-token-123");

    const tampered = Buffer.from(token);
    tampered[tampered.length - 5] = tampered[tampered.length - 5]! ^ 0x01;
    expect(() => f.decrypt(tampered)).toThrow();

    const home = makeTempDir("nako-vault-");
    const vault = new SecretsVault(home);
    try {
      vault.put("STRIPE_KEY", "sk_live_abc123456789", { note: "test key", origin: "you" });
      expect(vault.get("STRIPE_KEY")).toBe("sk_live_abc123456789");
      expect(vault.list().map((s) => s.name)).toEqual(["STRIPE_KEY"]);
      expect(vault.redact("curl -H sk_live_abc123456789")).toBe("curl -H [REDACTED:STRIPE_KEY]");
      expect(vault.remove("STRIPE_KEY")).toBe(true);
      expect(vault.get("STRIPE_KEY")).toBeNull();
    } finally {
      vault.close();
    }
  });
});

describe("MemoryStore & SkillsStore & Profiles", () => {
  test("a profile's old notes file joins its profile once, without repeating entries", () => {
    const home = makeTempDir("nako-mem-");
    mkdirSync(join(home, "memories"), { recursive: true });
    writeFileSync(join(home, "memories", "USER.md"), "No em dashes\n§\nAsk before prod\n");
    writeFileSync(join(home, "memories", "MEMORY.md"), "Host clock is UTC\n§\nAsk before prod\n");
    expect(new MemoryStore(home).readEntries()).toEqual(["No em dashes", "Ask before prod", "Host clock is UTC"]);
    expect(existsSync(join(home, "memories", "MEMORY.md"))).toBe(false);
    expect(readFileSync(join(home, "memories", "MEMORY.md.folded"), "utf8")).toBe("Host clock is UTC\n§\nAsk before prod\n");
    // Opening the profile again changes nothing.
    expect(new MemoryStore(home).readEntries()).toEqual(["No em dashes", "Ask before prod", "Host clock is UTC"]);
    expect(buildSystemPrompt({ profileHome: home, soul: "You are Nako.", memory: new MemoryStore(home) })).toBe(
      ["You are Nako.", "", "═".repeat(46), "USER PROFILE (who the user is and their standing rules) [2% — 50/2,200 chars]", "═".repeat(46), "No em dashes\n§\nAsk before prod\n§\nHost clock is UTC"].join("\n"),
    );
  });

  test("applies atomic memory batches and enforces char budget", () => {
    const home = makeTempDir("nako-mem-");
    const mem = new MemoryStore(home, 60);
    mem.apply([
      { action: "add", content: "First fact" },
      { action: "add", content: "Second fact" },
    ]);
    expect(mem.readEntries()).toEqual(["First fact", "Second fact"]);

    mem.apply([
      { action: "patch", old_text: "First", content: "Updated" },
      { action: "remove", old_text: "Second fact" },
    ]);
    expect(mem.readEntries()).toEqual(["Updated fact"]);

    expect(() => mem.apply([{ action: "add", content: "x".repeat(80) }])).toThrow();
    expect(mem.readEntries()).toEqual(["Updated fact"]);
  });

  test("discovers, views, and patches skills", () => {
    const home = makeTempDir("nako-skills-");
    const skills = new SkillsStore(home);
    skills.create(
      "demo-skill",
      `---\nname: demo-skill\ndescription: "Use when testing skills."\n---\n\n# Demo\nHello\n`,
      "software-development",
    );
    expect(skills.list().map((s) => s.name)).toEqual(["demo-skill"]);
    skills.writeLinkedFile("demo-skill", "references/guide.md", "Guide body");
    expect(skills.view("demo-skill", "references/guide.md").content).toBe("Guide body");
    skills.patch("demo-skill", "Hello", "Updated");
    expect(skills.view("demo-skill").content).toContain("Updated");
  });

  test("resolves multi-profile directories and parses .env files", () => {
    const root = makeTempDir("nako-profiles-");
    ensureProfileDirs(getProfileHome("default", root));
    ensureProfileDirs(getProfileHome("personal", root));
    expect(listProfiles(root)).toEqual(["default", "personal"]);
    expect(parseEnvFile('FOO="bar"\nexport BAZ=123\n# comment\n')).toEqual({
      FOO: "bar",
      BAZ: "123",
    });
  });
});
