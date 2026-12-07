#!/usr/bin/env bun
import { resolve } from "node:path";
import process from "node:process";
import { getRootHome } from "../src/config/index.ts";
import { ACCESS_LISTS } from "../src/db/access.ts";
import { handoffCommand } from "../src/gateway/control.ts";
import {
  accessCommand,
  authCommand,
  configCommand,
  cronCommand,
  desktopCommand,
  docsCommand,
  migrateCommand,
  profileCommand,
  secretCommand,
  sessionsCommand,
  slackCommand,
  statusCommand,
} from "../src/cli/admin.ts";
import { fail } from "../src/cli/helpers.ts";
import { runRouter, startService } from "../src/cli/serve.ts";
import { traceCommand } from "../src/cli/trace.ts";

const HELP = `nako-bun: the Nako Bun runtime

  serve [--profile <name>] [--port <n>] [--no-portal] [--no-cron] [--no-doc-sync] [--no-discord] [--no-slack] [--no-mcp] [--portal-dir <dir>]
  handoff  Hand the running Nako over to this release; its running turns finish where they are
  migrate [--from <dir>] [--to <dir>] [--db <sqlite-path-or-pg-url>] [--days <n>] [--all]
  cron list | run <id-or-name> | pause <id-or-name> | resume <id-or-name>   [--profile <name>]
  docs sync [--profile <name>] [--bootstrap] [--account <name>] [--drive-only] [--erp-only] | status [--profile <name>]
  sessions list [--archived] [--source <s>] [--limit <n>] [--profile <name>]
  sessions search <query> | archive <id> | unarchive <id> | rename <id> <title>
  trace [list] [--session <id>] [--limit <n>]   recent turns: time, rounds, history size
  trace show <turn>                              one turn step by step, with sizes and tokens
  trace summary [--session <id>] [--limit <n>]   each step's share of time across recent turns
  trace report [--days <n>] [--source <s>] [--session <id>]   where turn time goes, why tools fail, time per task
  trace calls [--days <n>] [--tool <name>] [--min-ms <n>] [--failed] [--waiting] [--group] [--json] [--limit <n>]   tool calls with what they ran
  secret list | set <name> [--note <text>] | get <name> | remove <name> | run <name> -- <command...>   [--profile <name>]
  slack post <channel>[:<thread_ts>] [--file <path>]... [--blocks <json file>] [--no-previews] < message   post markdown through the Slack connector; prints the ts
  slack edit <channel> <ts> [--blocks <json file>] < message | delete <channel> <ts> | download <file id or url> [--dir <dir>]   [--profile <name>]
  desktop setup [--install] [--no-test] | list | open <name> | stop <name> | purge <name> | pin <name> | unpin <name>   [--profile <name>]   virtual desktops with a real Chrome
  access [list] | add <list> <id>... | remove <list> <id>...   [--profile <name>]   who may talk to Nako: ${Object.keys(ACCESS_LISTS).join(", ")}
  config show | get <path> | set <path> [<value>] [--string] | unset <path>   [--profile <name>]   read or edit profile settings in the database
  slack backfill [--channel <id>]... [--dry-run] [--pace <seconds>] [--profile <name>]   rebuild the gateway log from Slack history for chats the bot posted in; safe to rerun; one call every 3s unless --pace says otherwise
  profile list | create <name>
  status
  auth

The home is $NAKO_BUN_HOME or ~/.nako-bun. secret set reads the value from stdin.`;

const SUBCOMMANDS = { migrate: migrateCommand, cron: cronCommand, docs: docsCommand, sessions: sessionsCommand, secret: secretCommand, desktop: desktopCommand, slack: slackCommand, access: accessCommand, config: configCommand };

/** Runs a command; `serve` keeps running and returns null. */
export async function main(argv: string[]): Promise<number | null> {
  const [cmd = "--help", ...rest] = argv;
  const agentDir = resolve(import.meta.dir, "..");
  try {
    if (Object.hasOwn(SUBCOMMANDS, cmd)) {
      await SUBCOMMANDS[cmd as keyof typeof SUBCOMMANDS](rest);
      return 0;
    }
    switch (cmd) {
      case "--help":
      case "-h":
      case "help":
        console.log(HELP);
        return 0;
      case "router":
        runRouter(rest, import.meta.path);
        return null;
      case "serve":
        if (process.env.NAKO_GATEWAY_LAUNCHER === "1") {
          console.log(await handoffCommand(getRootHome(), agentDir, true));
          return 0;
        }
        await startService(rest, import.meta.path, agentDir);
        return null;
      case "handoff":
        console.log(await handoffCommand(getRootHome(), agentDir, true));
        return 0;
      case "profile":
        profileCommand(rest);
        return 0;
      case "status":
        await statusCommand();
        return 0;
      case "trace":
        await traceCommand(rest);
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
