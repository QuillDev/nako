#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  ensureProfileDirs,
  getProfileHome,
  getRootHome,
  listProfiles,
  loadProfileConfig,
  loadProfileEnv,
  validateProfileName,
} from "../src/config/index.ts";
import { createAgentFacade } from "../src/agent/facade.ts";
import { CronScheduler, type Deliverer } from "../src/cron/scheduler.ts";
import { openDatabase } from "../src/db/database.ts";
import { describeTarget, migrate } from "../src/migrate/migrator.ts";
import { NakoRuntime } from "../src/runtime.ts";
import { createApi } from "../src/server/api.ts";
import { DiscordTransport } from "../src/transports/discord.ts";
import { PortalLink } from "../src/transports/portal-link.ts";
import { SlackTransport } from "../src/transports/slack.ts";
import { SecretsVault } from "../src/vault/vault.ts";

const HELP = `nako-bun: the Nako Bun runtime

  serve [--profile <name>] [--port <n>] [--no-portal] [--no-cron] [--no-discord] [--no-slack] [--no-mcp] [--portal-dir <dir>]
  migrate [--from <dir>] [--to <dir>] [--db <sqlite-path-or-pg-url>] [--days <n>] [--all]
  sessions list [--archived] [--source <s>] [--limit <n>] [--profile <name>]
  sessions search <query> | archive <id> | unarchive <id> | rename <id> <title>
  secret list | set <name> [--note <text>] | get <name> | remove <name> | run <name> -- <command...>   [--profile <name>]
  profile list | create <name>
  status
  auth

The home is $NAKO_BUN_HOME or ~/.nako-bun. secret set reads the value from stdin.`;

class UsageError extends Error {}

function fail(message: string): never {
  throw new UsageError(message);
}

/** The runtime database: the default profile's `database.url`, else `<home>/state.db`. */
function databaseTarget(root: string): string {
  return loadProfileConfig(root).database?.url ?? join(root, "state.db");
}

async function withRuntime<T>(profile: string | undefined, work: (runtime: NakoRuntime) => Promise<T>): Promise<T> {
  const root = getRootHome();
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(databaseTarget(root)), profile: profile ?? "default" });
  try {
    return await work(runtime);
  } finally {
    await runtime.close();
  }
}

function printTable(rows: string[][]): void {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  for (const row of rows) console.log(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "));
}

function when(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
}

async function readSecretValue(): Promise<string> {
  if (!process.stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
  process.stderr.write("value (hidden): ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((done, reject) => {
    let value = "";
    const finish = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") {
          finish();
          done(value);
          return;
        }
        if (char === "\u0003") {
          finish();
          reject(new UsageError("cancelled"));
          return;
        }
        value = char === "\u007f" ? value.slice(0, -1) : value + char;
      }
    };
    process.stdin.on("data", onData);
  });
}

function envList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function ensureApiToken(root: string): string {
  const path = join(root, "api-token");
  if (!existsSync(path)) writeFileSync(path, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
  return readFileSync(path, "utf8").trim();
}

async function serve(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      profile: { type: "string" },
      port: { type: "string" },
      "no-portal": { type: "boolean" },
      "no-cron": { type: "boolean" },
      "no-discord": { type: "boolean" },
      "no-slack": { type: "boolean" },
      "no-mcp": { type: "boolean" },
      "portal-dir": { type: "string" },
    },
  });
  const root = getRootHome();
  const profile = validateProfileName(values.profile ?? "default");
  const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? "8650");
  ensureProfileDirs(getProfileHome(profile, root));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(databaseTarget(root)), profile });
  runtime.facade = createAgentFacade(runtime, { connectMcp: !values["no-mcp"] });
  const profileHome = runtime.profileHome(profile);
  const env: Record<string, string | undefined> = { ...loadProfileEnv(profileHome), ...process.env };
  const deliverers: Record<string, Deliverer> = {};
  const stops: Array<() => unknown> = [];

  let portal: PortalLink | null = null;
  if (!values["no-portal"]) {
    const link = new PortalLink(runtime, { portalDir: values["portal-dir"] ? resolve(values["portal-dir"]) : undefined });
    const target = link.target();
    if (target) {
      link.start();
      portal = link;
      deliverers.portal = async (to, text) => {
        await link.post(to.chatId ?? "inbox", text);
      };
      stops.push(() => link.stop());
      console.log(`portal: dialing ${new URL(target.url).origin}`);
    } else {
      console.log("portal: the portal dir has no local-url or local-token; not connecting");
    }
  }

  let discord: DiscordTransport | null = null;
  if (!values["no-discord"] && env.DISCORD_BOT_TOKEN) {
    const transport = new DiscordTransport(runtime, {
      token: env.DISCORD_BOT_TOKEN,
      allowedUsers: envList(env.DISCORD_ALLOWED_USERS),
      homeChannel: env.DISCORD_HOME_CHANNEL ?? null,
      profile,
    });
    transport.start();
    discord = transport;
    deliverers.discord = (to, text) => transport.deliver(to.chatId, text);
    stops.push(() => transport.stop());
    console.log("discord: connecting");
  }

  let slack: SlackTransport | null = null;
  if (!values["no-slack"] && env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN) {
    const transport = new SlackTransport(runtime, {
      botToken: env.SLACK_BOT_TOKEN,
      appToken: env.SLACK_APP_TOKEN,
      allowedUsers: envList(env.SLACK_ALLOWED_USERS),
      homeChannel: env.SLACK_HOME_CHANNEL ?? null,
      homeThread: env.SLACK_HOME_CHANNEL_THREAD_ID ?? null,
      profile,
    });
    transport.start().catch((error: unknown) => console.error("slack: couldn't start", error));
    slack = transport;
    deliverers.slack = (to, text) => transport.deliver(to.chatId, text, to.threadId);
    stops.push(() => transport.stop());
    console.log("slack: connecting");
  }

  let cron: CronScheduler | null = null;
  if (!values["no-cron"]) {
    const scheduler = new CronScheduler({
      profileHome,
      deliverers,
      run: async (job, prompt) => {
        const out = await runtime.handleInbound({
          platform: "cron",
          chatId: `${job.id}:${Date.now()}`,
          title: job.name ?? job.id,
          text: prompt,
          profile,
        });
        return { text: out.text, ok: out.outcome === "success" };
      },
    });
    scheduler.start();
    cron = scheduler;
    stops.push(() => scheduler.stop());
    console.log(`cron: ${scheduler.listJobs().filter((j) => j.enabled !== false).length} enabled jobs`);
  }

  const api = createApi(runtime, {
    token: ensureApiToken(root),
    status: {
      portal: () => portal?.connected ?? false,
      discord: () => discord !== null,
      slack: () => slack !== null,
      cronJobs: () => cron?.listJobs().length ?? 0,
    },
  }).listen({ hostname: "127.0.0.1", port });
  console.log(`api: http://127.0.0.1:${api.server?.port}/api (token in ${join(root, "api-token")})`);

  const shutdown = async () => {
    for (const stop of stops.toReversed()) await stop();
    await api.stop();
    await runtime.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function migrateCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      db: { type: "string" },
      days: { type: "string" },
      all: { type: "boolean" },
    },
  });
  const from = resolve(values.from ?? join(homedir(), ".nako"));
  const to = resolve(values.to ?? getRootHome());
  const days = values.days === undefined ? undefined : z.coerce.number().positive().parse(values.days);
  const report = await migrate({ from, to, db: values.db, days, all: values.all ?? false, log: (line) => console.log(line) });
  console.log(`migrated ${report.from} -> ${report.to} (database ${describeTarget(report.db)})`);
}

async function sessionsCommand(argv: string[]): Promise<void> {
  const [sub = "list", ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      archived: { type: "boolean" },
      source: { type: "string" },
      limit: { type: "string" },
      profile: { type: "string" },
    },
  });
  await withRuntime(values.profile, async (runtime) => {
    const store = runtime.store;
    if (sub === "list") {
      const rows = await store.listSessions({
        source: values.source,
        archived: values.archived ? true : undefined,
        profileName: runtime.profile,
        limit: z.coerce.number().int().positive().parse(values.limit ?? "50"),
      });
      printTable([
        ["ID", "SOURCE", "LAST ACTIVE", "MSGS", "TITLE"],
        ...rows.map((r) => [r.id, r.source, when(r.last_activity_at), String(r.message_count), r.title ?? ""]),
      ]);
      return;
    }
    if (sub === "search") {
      const query = positionals.join(" ");
      if (!query) fail("sessions search <query>");
      const hits = await store.searchMessages(query, { limit: z.coerce.number().int().positive().parse(values.limit ?? "20") });
      for (const hit of hits) {
        console.log(`${hit.sessionId}  ${when(hit.timestamp)}  ${hit.title ?? ""}\n  ${hit.role}: ${hit.snippet.replace(/\s+/g, " ")}`);
      }
      return;
    }
    const [id, ...titleParts] = positionals;
    if (!id) fail(`sessions ${sub} <id>`);
    if (!(await store.getSession(id))) fail(`No session ${id}`);
    if (sub === "archive" || sub === "unarchive") {
      await store.setArchived(id, sub === "archive");
      console.log(`${sub}d ${id}`);
    } else if (sub === "rename") {
      const title = titleParts.join(" ").trim();
      if (!title) fail("sessions rename <id> <title>");
      await store.setTitle(id, title);
      console.log(`renamed ${id}: ${title}`);
    } else {
      fail(`Unknown sessions command "${sub}"`);
    }
  });
}

async function secretCommand(argv: string[]): Promise<void> {
  const split = argv.indexOf("--");
  const head = split === -1 ? argv : argv.slice(0, split);
  const command = split === -1 ? [] : argv.slice(split + 1);
  const [sub = "list", ...rest] = head;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { note: { type: "string" }, profile: { type: "string" } },
  });
  const vault = new SecretsVault(getProfileHome(validateProfileName(values.profile ?? "default"), getRootHome()));
  try {
    const name = positionals[0];
    if (sub === "list") {
      printTable([["NAME", "ORIGIN", "UPDATED", "NOTE"], ...vault.list().map((s) => [s.name, s.origin, when(s.updated_at), s.note])]);
    } else if (!name) {
      fail(`secret ${sub} <name>`);
    } else if (sub === "set") {
      vault.put(name, await readSecretValue(), { note: values.note, origin: "you" });
      console.log(`stored ${name}`);
    } else if (sub === "get") {
      const value = vault.get(name);
      if (value === null) fail(`No secret ${name}`);
      process.stdout.write(`${value}\n`);
    } else if (sub === "remove") {
      if (!vault.remove(name)) fail(`No secret ${name}`);
      console.log(`removed ${name}`);
    } else if (sub === "run") {
      if (command.length === 0) fail("secret run <name> -- <command...>");
      const value = vault.get(name);
      if (value === null) fail(`No secret ${name}`);
      const proc = Bun.spawn(command, { env: { ...process.env, [name]: value }, stdio: ["inherit", "inherit", "inherit"] });
      process.exitCode = await proc.exited;
    } else {
      fail(`Unknown secret command "${sub}"`);
    }
  } finally {
    vault.close();
  }
}

function profileCommand(argv: string[]): void {
  const [sub = "list", name] = argv;
  const root = getRootHome();
  if (sub === "list") {
    for (const profile of listProfiles(root)) console.log(`${profile}  ${getProfileHome(profile, root)}`);
  } else if (sub === "create") {
    if (!name || name === "default") fail("profile create <name>");
    const home = getProfileHome(validateProfileName(name), root);
    if (existsSync(home)) fail(`Profile ${name} already exists`);
    ensureProfileDirs(home);
    console.log(`created ${name} at ${home}`);
  } else {
    fail(`Unknown profile command "${sub}"`);
  }
}

async function statusCommand(): Promise<void> {
  const root = getRootHome();
  console.log(`home      ${root}`);
  console.log(`database  ${describeTarget(databaseTarget(root))}`);
  await withRuntime(undefined, async (runtime) => {
    for (const profile of runtime.profiles()) {
      const home = runtime.profileHome(profile);
      const sessions = await runtime.store.listSessions({ profileName: profile, includeArchived: true, limit: 100_000 });
      const env = loadProfileEnv(home);
      const jobs = new CronScheduler({ profileHome: home, run: () => Promise.resolve({ text: "", ok: true }) }).listJobs();
      const chats = [env.DISCORD_BOT_TOKEN ? "discord" : null, env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN ? "slack" : null].filter(Boolean);
      console.log(
        `profile   ${profile}: ${sessions.length} open sessions, ${runtime.vault(profile).list().length} secrets, ` +
          `${jobs.filter((j) => j.enabled !== false).length}/${jobs.length} cron jobs on, chat: ${chats.join(", ") || "none"}`,
      );
    }
  });
  const portalDir = join(root, "nako-portal");
  console.log(`portal    ${existsSync(join(portalDir, "local-url")) ? `configured (${portalDir})` : "not configured"}`);
}

const AuthFileSchema = z.looseObject({
  providers: z.record(z.string(), z.unknown()).optional(),
  credential_pool: z.record(z.string(), z.unknown()).optional(),
  active_provider: z.string().nullish(),
});

/** Which credentials each profile has, by name only. */
function authCommand(): void {
  const root = getRootHome();
  for (const profile of listProfiles(root)) {
    const home = getProfileHome(profile, root);
    const lines: string[] = [];
    const authPath = join(home, "auth.json");
    if (existsSync(authPath)) {
      const auth = AuthFileSchema.safeParse(JSON.parse(readFileSync(authPath, "utf8")));
      if (auth.success) {
        const names = [...new Set([...Object.keys(auth.data.providers ?? {}), ...Object.keys(auth.data.credential_pool ?? {})])].toSorted();
        lines.push(`signed in: ${names.join(", ") || "none"}${auth.data.active_provider ? ` (active: ${auth.data.active_provider})` : ""}`);
      }
    }
    const logins = join(home, "claude-logins");
    if (existsSync(logins)) lines.push(`claude logins: ${readdirSync(logins).length}`);
    const keys = Object.keys(loadProfileEnv(home)).filter((k) => /_(API_KEY|TOKEN)$/.test(k)).toSorted();
    if (keys.length > 0) lines.push(`keys in .env: ${keys.join(", ")}`);
    console.log(`${profile}\n  ${lines.join("\n  ") || "no credentials"}`);
  }
}

/** Runs a command; `serve` keeps running and returns null. */
export async function main(argv: string[]): Promise<number | null> {
  const [cmd = "--help", ...rest] = argv;
  try {
    switch (cmd) {
      case "--help":
      case "-h":
      case "help":
        console.log(HELP);
        return 0;
      case "serve":
        await serve(rest);
        return null;
      case "migrate":
        await migrateCommand(rest);
        return 0;
      case "sessions":
        await sessionsCommand(rest);
        return 0;
      case "secret":
        await secretCommand(rest);
        return 0;
      case "profile":
        profileCommand(rest);
        return 0;
      case "status":
        await statusCommand();
        return 0;
      case "auth":
        authCommand();
        return 0;
      default:
        fail(`Unknown command "${cmd}"\n\n${HELP}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  if (code !== null) process.exit(typeof process.exitCode === "number" && code === 0 ? process.exitCode : code);
}
