import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as runCli } from "../bin/nako-bun.ts";
import { createAgentFacade } from "../src/agent/facade.ts";
import { resolveDatabaseTarget } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import type { FetchLike } from "../src/providers/http.ts";
import { NakoRuntime } from "../src/runtime.ts";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "nako-config-db-"));
}

async function captureCli(home: string, argv: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const prevHome = process.env.NAKO_BUN_HOME;
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  process.env.NAKO_BUN_HOME = home;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  try {
    const code = await runCli(argv);
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (prevHome === undefined) delete process.env.NAKO_BUN_HOME;
    else process.env.NAKO_BUN_HOME = prevHome;
  }
}

test("database config wins over config.yaml and live DB edits reach the next turn without a restart", async () => {
  const root = makeTempHome();
  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-test\n", "utf8");
  writeFileSync(
    join(root, "config.yaml"),
    [
      "model: { provider: openai, default: gpt-5.4 }",
      "slack:",
      "  channel_prompts: { C1: YAML-RULES }",
    ].join("\n"),
    "utf8",
  );
  const seen: Array<{ model: string; instructions: string }> = [];
  const fakeFetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; instructions: string };
    seen.push({ model: body.model, instructions: body.instructions });
    return new Response(
      [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}`,
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1}}}',
      ].join("\n\n") + "\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(join(root, "state.db")) });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fakeFetch });
  try {
    // Before migration, config.yaml is used.
    await runtime.handleInbound({ platform: "slack", chatId: "C1:1", text: "first" });
    expect(seen[0]!.model).toBe("gpt-5.4");
    expect(seen[0]!.instructions).toContain("YAML-RULES");

    // Once saved to the database, DB wins over config.yaml immediately on the next turn.
    await runtime.config.set("default", {
      model: { provider: "openai", default: "gpt-5.4-mini" },
      slack: { channel_prompts: { C1: "DB-RULES" } },
    });
    await runtime.handleInbound({ platform: "slack", chatId: "C1:2", text: "second" });
    expect(seen[1]!.model).toBe("gpt-5.4-mini");
    expect(seen[1]!.instructions).toContain("DB-RULES");
    expect(seen[1]!.instructions).not.toContain("YAML-RULES");
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("config CLI migrates active settings, drops dead legacy keys, and supports get/set/unset", async () => {
  const root = makeTempHome();
  const personalDir = join(root, "profiles", "personal");
  mkdirSync(personalDir, { recursive: true });
  writeFileSync(
    join(root, "config.yaml"),
    [
      "_config_version: 13",
      "database: { journal_mode: wal }",
      "kanban: { enabled: true }",
      "gateway: { port: 9999 }",
      "model: { provider: openai, default: gpt-5.4, reasoning_effort: medium }",
      "terminal: { cwd: ., timeout: 180, container_cpu: 2 }",
      "compression: { threshold: 0.5, handoff: false }",
      "agent: { max_turns: 200, verbose: true }",
      "slack: { channel_prompts: { C1: KEEP-ME } }",
      "platforms:",
      "  slack:",
      "    home_channel: { chat_id: D1 }",
      "    extra: { free_response_channels: C1, allow_bots: all, reply_in_thread: false }",
      "  discord: { enabled: true }",
      "plugins:",
      "  enabled: [nako-portal]",
      "  entries:",
      "    nako-portal: { settings: { port: 8797 } }",
      "    claude-subscription-directsdk-experimental:",
      "      settings: { accounts: [{ label: primary, config_dir: /tmp/claude, enabled: true }] }",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(personalDir, "config.yaml"), "model: { provider: openrouter, default: test-model }\n", "utf8");

  try {
    const mig1 = await captureCli(root, ["config", "migrate", "--all"]);
    expect(mig1.code).toBe(0);
    const res1 = JSON.parse(mig1.stdout) as { results: Array<{ profile: string; status: string; keys: string[] }> };
    expect(res1.results.map((r) => [r.profile, r.status])).toEqual([
      ["default", "migrated"],
      ["personal", "migrated"],
    ]);

    const shown = await captureCli(root, ["config", "show"]);
    expect(shown.code).toBe(0);
    const parsed = JSON.parse(shown.stdout) as Record<string, unknown>;
    expect(parsed.kanban).toBeUndefined();
    expect(parsed.gateway).toBeUndefined();
    expect("_config_version" in parsed).toBe(false);
    expect(parsed.database).toBeUndefined();
    expect(parsed.terminal).toEqual({ cwd: ".", timeout: 180 });
    expect(parsed.compression).toEqual({ handoff: false });
    expect(parsed.agent).toEqual({ max_turns: 200 });
    expect(parsed.platforms).toEqual({ slack: { extra: { free_response_channels: "C1", allow_bots: "all" } } });
    expect(parsed.plugins).toEqual({
      entries: {
        "claude-subscription-directsdk-experimental": {
          settings: { accounts: [{ label: "primary", config_dir: "/tmp/claude", enabled: true }] },
        },
      },
    });

    // Re-running migrate skips already-migrated profiles unless --force is passed.
    const mig2 = await captureCli(root, ["config", "migrate"]);
    expect(JSON.parse(mig2.stdout).results[0].status).toBe("skipped");

    // Set, get, unset update DB directly and leave config.yaml untouched.
    const setRes = await captureCli(root, ["config", "set", "agent.max_turns", "350"]);
    expect(setRes.code).toBe(0);
    expect((await captureCli(root, ["config", "get", "agent.max_turns"])).stdout.trim()).toBe("350");

    const unsetRes = await captureCli(root, ["config", "unset", "agent.max_turns"]);
    expect(JSON.parse(unsetRes.stdout).removed).toBe(true);
    expect((await captureCli(root, ["config", "get", "agent.max_turns"])).code).toBe(1);

    // Force-migrate re-imports from config.yaml.
    const migForce = await captureCli(root, ["config", "migrate", "--force"]);
    expect(JSON.parse(migForce.stdout).results[0].status).toBe("migrated");
    expect((await captureCli(root, ["config", "get", "agent.max_turns"])).stdout.trim()).toBe("200");
    expect(existsSync(join(root, "config.yaml"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveDatabaseTarget prefers NAKO_DATABASE_URL env over config.yaml over default state.db", () => {
  const root = makeTempHome();
  try {
    expect(resolveDatabaseTarget(root, {})).toBe(join(root, "state.db"));
    writeFileSync(join(root, "config.yaml"), "database:\n  url: postgres://from-yaml/db\n", "utf8");
    expect(resolveDatabaseTarget(root, {})).toBe("postgres://from-yaml/db");
    writeFileSync(join(root, ".env"), "NAKO_DATABASE_URL=postgres://from-dotenv/db\n", "utf8");
    expect(resolveDatabaseTarget(root, {})).toBe("postgres://from-dotenv/db");
    expect(resolveDatabaseTarget(root, { NAKO_DATABASE_URL: "postgres://from-env/db" })).toBe("postgres://from-env/db");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
