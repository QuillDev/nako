/** Shared CLI helpers: runtime lifecycle, formatting, secret input, and access seeding. */
import process from "node:process";
import { getRootHome, resolveDatabaseTarget, slackSettings } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime } from "../runtime.ts";

export class UsageError extends Error {}

export function fail(message: string): never {
  throw new UsageError(message);
}

/** The runtime database: NAKO_DATABASE_URL, else `<home>/state.db`. */
export function databaseTarget(root: string): string {
  return resolveDatabaseTarget(root);
}

export async function withRuntime<T>(profile: string | undefined, work: (runtime: NakoRuntime) => Promise<T>): Promise<T> {
  const root = getRootHome();
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(databaseTarget(root)), profile: profile ?? "default" });
  try {
    return await work(runtime);
  } finally {
    await runtime.close();
  }
}

export function printTable(rows: string[][]): void {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  for (const row of rows) console.log(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "));
}

export function when(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
}

export async function readSecretValue(): Promise<string> {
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

export function envList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** What a script piped in, minus its last newline; nothing at a terminal. */
export async function pipedText(): Promise<string> {
  return (process.stdin.isTTY ? "" : await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
}

/** The first start after access moved into the database copies the old .env and config lists in. */
export async function seedAccess(runtime: NakoRuntime, profile: string, env: Record<string, string | undefined>): Promise<void> {
  return runtime.access.seed(profile, {
    "slack-users": envList(env.SLACK_ALLOWED_USERS),
    "slack-admins": slackSettings(await runtime.config.get(profile)).adminUsers,
    "discord-users": envList(env.DISCORD_ALLOWED_USERS),
    "discord-owners": envList(env.DISCORD_OWNER_USERS),
  });
}

/** Turns the Slack module on, once, for the profile that ran Slack before it was a module. */
export async function seedSlackModule(runtime: NakoRuntime, profile: string, env: Record<string, string | undefined>): Promise<void> {
  const seeded = `slack-module-seeded:${profile}`;
  if (await runtime.store.getKv(seeded)) return;
  const config = await runtime.config.get(profile);
  if (!config.modules?.slack && env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN) {
    await runtime.config.update(profile, (draft) => { draft.modules = { ...draft.modules, slack: { enabled: true } }; });
  }
  await runtime.store.setKv(seeded, "1");
}

/** Turns the Discord module on, once, for the profile that ran Discord before it was a module. */
export async function seedDiscordModule(runtime: NakoRuntime, profile: string, env: Record<string, string | undefined>): Promise<void> {
  const seeded = `discord-module-seeded:${profile}`;
  if (await runtime.store.getKv(seeded)) return;
  const config = await runtime.config.get(profile);
  if (!config.modules?.discord && env.DISCORD_BOT_TOKEN) {
    await runtime.config.update(profile, (draft) => { draft.modules = { ...draft.modules, discord: { enabled: true } }; });
  }
  await runtime.store.setKv(seeded, "1");
}
