import { afterEach, describe, expect, test } from "bun:test";
import { Database as BunSqlite } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ConfigStore } from "../src/db/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { migrate } from "../src/migrate/migrator.ts";
import { SecretsVault } from "../src/vault/vault.ts";

const NOW = new Date("2026-11-27T12:00:00Z");
const DAY = 86_400;
const now = NOW.getTime() / 1000;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, content: string, mode = 0o644): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, { mode });
}

/** The legacy Nako state.db layout (the columns migration reads, plus some it doesn't). */
function legacyStateDb(path: string): BunSqlite {
  const db = new BunSqlite(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, session_key TEXT, chat_id TEXT,
    chat_type TEXT, thread_id TEXT, display_name TEXT, model TEXT, model_config TEXT, system_prompt TEXT, parent_session_id TEXT,
    started_at REAL NOT NULL, ended_at REAL, end_reason TEXT, message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0,
    input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0, cwd TEXT, billing_provider TEXT, title TEXT,
    last_activity_at REAL, profile_name TEXT, archived INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0)`);
  db.run(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT,
    tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, token_count INTEGER, finish_reason TEXT,
    reasoning TEXT, reasoning_content TEXT, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, message_uid TEXT)`);
  db.run(`CREATE TABLE session_model_usage (session_id TEXT NOT NULL, model TEXT NOT NULL, billing_provider TEXT, task TEXT,
    api_call_count INTEGER DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0, estimated_cost_usd REAL DEFAULT 0, first_seen REAL, last_seen REAL)`);
  return db;
}

function addSession(db: BunSqlite, id: string, fields: { source?: string; title: string; archived?: number; lastActive: number; chat?: string }) {
  db.query(
    `INSERT INTO sessions (id, source, chat_id, started_at, title, last_activity_at, archived, billing_provider, model, message_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'anthropic', 'claude-opus-4-6', 0)`,
  ).run(id, fields.source ?? "portal", fields.chat ?? null, fields.lastActive - 60, fields.title, fields.lastActive, fields.archived ?? 0);
}

function addMessage(db: BunSqlite, session: string, role: string, content: string, at: number, extra: { active?: number; reasoning?: string } = {}) {
  db.query(
    "INSERT INTO messages (session_id, role, content, timestamp, active, reasoning_content) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(session, role, content, at, extra.active ?? 1, extra.reasoning ?? null);
}

type Fixture = { root: string; prefix: string; personalWriter: BunSqlite };

/** A fake ~/.nako: the default profile closed cleanly, `personal` with a gateway still writing. */
function buildFixture(): Fixture {
  const root = tempDir("nako-src-");
  const prefix = randomBytes(4).toString("hex");
  write(join(root, "SOUL.md"), "be direct\n");
  write(join(root, "memories", "MEMORY.md"), "fact one\n§\nfact two\n");
  write(join(root, "memories", "USER.md"), "Alex\n");
  write(join(root, "skills", "devops", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: ship it\n---\nsteps\n");
  write(join(root, "skills", "devops", "deploy", "references", "notes.md"), "pitfalls\n");
  write(join(root, "cron", "jobs.json"), JSON.stringify({ jobs: [{ id: "j1", prompt: "hi", schedule: { kind: "interval", minutes: 5 } }] }));
  write(join(root, "auth.json"), '{"providers":{}}\n', 0o600);
  write(join(root, "config.yaml"), "model:\n  default: claude-opus-4-6\n");
  write(join(root, ".env"), "DISCORD_BOT_TOKEN=abc\n", 0o600);
  write(join(root, "claude-logins", "work", ".credentials.json"), '{"token":"t"}\n', 0o600);
  write(join(root, "mcp-tokens", "github.json"), '{"access":"x"}\n', 0o600);
  write(join(root, "logs", "gateway.log"), "not migrated\n");
  const vault = new SecretsVault(root);
  vault.put("STRIPE_KEY", "sk_test_123456", { note: "test key" });
  vault.close();

  const state = legacyStateDb(join(root, "state.db"));
  addSession(state, `${prefix}-open`, { title: "Open thread", lastActive: now - 200 * DAY, chat: "c1" });
  addMessage(state, `${prefix}-open`, "user", "hello there", now - 200 * DAY);
  addMessage(state, `${prefix}-open`, "assistant", "hi! how can I help", now - 200 * DAY + 5, { reasoning: "greet" });
  addMessage(state, `${prefix}-open`, "user", "old compacted turn", now - 200 * DAY + 6, { active: 0 });
  addSession(state, `${prefix}-recent-archived`, { title: "Recently archived", archived: 1, lastActive: now - 5 * DAY, source: "slack" });
  addMessage(state, `${prefix}-recent-archived`, "user", "slack question", now - 5 * DAY);
  addSession(state, `${prefix}-old-archived`, { title: "Long archived", archived: 1, lastActive: now - 90 * DAY });
  addMessage(state, `${prefix}-old-archived`, "user", "ancient", now - 90 * DAY);
  const usage = state.query(
    `INSERT INTO session_model_usage (session_id, model, billing_provider, task, api_call_count, input_tokens, output_tokens, estimated_cost_usd, first_seen, last_seen)
     VALUES (?, 'claude-opus-4-6', 'anthropic', ?, ?, ?, ?, ?, ?, ?)`,
  );
  usage.run(`${prefix}-open`, "chat", 2, 1000, 200, 0.5, now - 200 * DAY, now - 200 * DAY);
  usage.run(`${prefix}-open`, "title", 1, 50, 10, 0.01, now - 199 * DAY, now - 199 * DAY);
  state.close();

  const personal = join(root, "profiles", "personal");
  write(join(personal, "SOUL.md"), "personal soul\n");
  write(join(personal, "memories", "MEMORY.md"), "anime list\n");
  const personalVault = new SecretsVault(personal);
  personalVault.put("ANILIST_TOKEN", "anilist-token-value");
  personalVault.close();
  const personalWriter = legacyStateDb(join(personal, "state.db"));
  addSession(personalWriter, `${prefix}-personal`, { title: "Watchlist", lastActive: now - DAY, source: "discord" });
  addMessage(personalWriter, `${prefix}-personal`, "user", "recommend a show", now - DAY);
  mkdirSync(join(root, "profiles", ".trash"), { recursive: true });
  cleanups.push(() => personalWriter.close());
  return { root, prefix, personalWriter };
}

/** Every file under a tree with its bytes' hash and mode; a live -shm index is listed but not hashed. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        const st = statSync(path);
        out[relative(root, path)] = entry.name.endsWith("-shm")
          ? "shm"
          : `${createHash("sha256").update(readFileSync(path)).digest("hex")}:${(st.mode & 0o777).toString(8)}:${st.mtimeMs}`;
      }
    }
  };
  walk(root);
  return out;
}

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

const targets: Array<{ name: string; url: () => string | undefined }> = [
  { name: "SQLite", url: () => undefined },
  { name: "Postgres", url: () => process.env.NAKO_TEST_POSTGRES_URL },
];

for (const target of targets) {
  const enabled = target.name === "SQLite" || !!process.env.NAKO_TEST_POSTGRES_URL;
  describe.skipIf(!enabled)(`migrate into ${target.name}`, () => {
    test("combines legacy homes, leaves the source untouched, and re-runs without duplicates", async () => {
      const fx = buildFixture();
      const to = tempDir("nako-bun-dst-");
      const db = target.url() ?? join(to, "state.db");
      const ids = ["open", "recent-archived", "old-archived", "personal"].map((s) => `${fx.prefix}-${s}`);
      if (target.url()) {
        cleanups.push(async () => {
          const pg = await openDatabase(target.url()!);
          await pg.db.deleteFrom("sessions").where("id", "in", ids).execute();
          await pg.db.deleteFrom("kv").where("key", "in", [...ids.map((id) => `migrate:messages:${id}`), "config:default"]).execute();
          await pg.close();
        });
      }
      const before = snapshot(fx.root);

      const first = await migrate({ from: fx.root, to, db, now: NOW });
      expect(snapshot(fx.root)).toEqual(before);
      expect(first.sources.map((p) => [p.source, p.sessions, p.messages])).toEqual([
        ["default", 2, 4],
        ["personal", 1, 1],
      ]);

      expect(readFileSync(join(to, "SOUL.md"), "utf8")).toBe("be direct\n");
      expect(readFileSync(join(to, "memories", "MEMORY.md"), "utf8")).toBe("fact one\n§\nfact two\n");
      expect(readFileSync(join(to, "skills", "devops", "deploy", "references", "notes.md"), "utf8")).toBe("pitfalls\n");
      expect(JSON.parse(readFileSync(join(to, "cron", "jobs.json"), "utf8")).jobs[0].id).toBe("j1");
      expect(readFileSync(join(to, "claude-logins", "work", ".credentials.json"), "utf8")).toBe('{"token":"t"}\n');
      expect(existsSync(join(to, "config.yaml"))).toBe(false);
      for (const secret of [".env", "auth.json", "mcp-tokens/github.json", "agent-secrets/vault.db", "agent-secrets/vault.key"]) {
        expect([secret, mode(join(to, secret))]).toEqual([secret, "600"]);
      }
      expect(readdirSync(to)).not.toContain("logs");
      expect(readdirSync(join(to, "legacy"))).toEqual(["personal"]);
      expect(readFileSync(join(to, "legacy", "personal", "SOUL.md"), "utf8")).toBe("personal soul\n");

      const vault = new SecretsVault(to);
      expect(vault.get("ANILIST_TOKEN")).toBe("anilist-token-value");
      expect(vault.get("STRIPE_KEY")).toBe("sk_test_123456");
      expect(vault.about("STRIPE_KEY")?.note).toBe("test key");
      vault.put("TARGET_ONLY", "made-in-nako-bun");
      vault.close();
      expect(existsSync(join(to, "profiles"))).toBe(false);

      const readTarget = async () => {
        const appDb = await openDatabase(db);
        try {
          const store = new SessionStore(appDb);
          const config = await new ConfigStore(store).get();
          const sessions = await appDb.db.selectFrom("sessions").selectAll().where("id", "in", ids).orderBy("id").execute();
          const messages = await appDb.db
            .selectFrom("messages")
            .select(["session_id", "role", "content", "active", "reasoning"])
            .where("session_id", "in", ids)
            .orderBy("id")
            .execute();
          const usage = await appDb.db.selectFrom("session_model_usage").selectAll().where("session_id", "in", ids).execute();
          const hits = await store.searchMessages("recommend show");
          return { config, sessions, messages, usage, hits: hits.filter((h) => ids.includes(h.sessionId)).length };
        } finally {
          await appDb.close();
        }
      };

      const once = await readTarget();
      expect(once.config).toEqual({ model: { default: "claude-opus-4-6" } });
      expect(once.sessions.map((s) => [s.id.slice(9), s.account_id, s.title, Number(s.archived), s.provider])).toEqual([
        ["open", "default", "Open thread", 0, "anthropic"],
        ["personal", "default", "Watchlist", 0, "anthropic"],
        ["recent-archived", "default", "Recently archived", 1, "anthropic"],
      ]);
      expect(once.messages.map((m) => [m.content, Number(m.active), m.reasoning])).toEqual([
        ["hello there", 1, null],
        ["hi! how can I help", 1, "greet"],
        ["old compacted turn", 0, null],
        ["slack question", 1, null],
        ["recommend a show", 1, null],
      ]);
      expect(once.usage.map((u) => [u.session_id.slice(9), u.provider, Number(u.api_call_count), Number(u.input_tokens)])).toEqual([
        ["open", "anthropic", 3, 1050],
      ]);
      expect(once.hits).toBe(1);

      // Same source again: nothing doubles and nothing is rewritten.
      const second = await migrate({ from: fx.root, to, db, now: NOW });
      expect(second.sources.map((p) => [p.sessions, p.transcripts, p.secrets])).toEqual([
        [2, 0, 0],
        [1, 0, 0],
      ]);
      expect(await readTarget()).toEqual(once);

      // The source moves on (the live gateway writes): the target follows, and its own secret stays.
      addMessage(fx.personalWriter, `${fx.prefix}-personal`, "assistant", "try Frieren", now);
      fx.personalWriter.query("UPDATE sessions SET title = 'Watchlist 2', last_activity_at = ? WHERE id = ?").run(now, `${fx.prefix}-personal`);
      const sourceVault = new SecretsVault(fx.root);
      sourceVault.put("STRIPE_KEY", "sk_test_rotated");
      sourceVault.close();
      await migrate({ from: fx.root, to, db, now: NOW });
      const third = await readTarget();
      expect(third.messages.filter((m) => m.session_id === `${fx.prefix}-personal`).map((m) => m.content)).toEqual([
        "recommend a show",
        "try Frieren",
      ]);
      expect(third.messages.length).toBe(6);
      expect(third.sessions.find((s) => s.id === `${fx.prefix}-personal`)?.title).toBe("Watchlist 2");
      const after = new SecretsVault(to);
      expect([after.get("STRIPE_KEY"), after.get("TARGET_ONLY")]).toEqual(["sk_test_rotated", "made-in-nako-bun"]);
      after.close();

      // --all brings the long-archived session too; --days widens the window the same way.
      const everything = await migrate({ from: fx.root, to, db, now: NOW, all: true });
      expect(everything.sources[0]!.sessions).toBe(3);
      const wider = await migrate({ from: fx.root, to, db, now: NOW, days: 100 });
      expect(wider.sources[0]!.sessions).toBe(3);
      expect((await readTarget()).messages.length).toBe(7);
    });
  });
}

test("importing legacy history cannot replace a member's conversation with the same id", async () => {
  const from = tempDir("nako-old-");
  const source = legacyStateDb(join(from, "state.db"));
  addSession(source, "shared", { title: "Old chat", lastActive: now });
  addMessage(source, "shared", "user", "old question", now);
  source.close();
  const to = tempDir("nako-new-");
  const db = await openDatabase(join(to, "state.db"));
  try {
    const store = new SessionStore(db);
    await store.createSession({ id: "shared", source: "portal", accountId: "guest", userId: "member" });
    await store.appendMessage({ sessionId: "shared", role: "user", content: "my question" });
    await expect(migrate({ from, to })).rejects.toThrow("already exists");
    expect((await store.getSession("shared"))?.account_id).toBe("guest");
    expect((await store.getMessages("shared")).map(m => m.content)).toEqual(["my question"]);
  } finally {
    await db.close();
  }
});
