#!/usr/bin/env bun
import { createAgentFacade } from "../src/agent/facade.ts";
import { nextServiceRelease, readBuildInfo } from "../src/build-info.ts";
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
  loadProfileEnv,
  resolveDatabaseTarget,
  slackSettings,
  validateProfileName,
} from "../src/config/index.ts";
import { getConfigPath, setConfigPath, unsetConfigPath } from "../src/db/config.ts";
import { callEndpoint, type Endpoint, handoffCommand, lockSupervisor, serveControl } from "../src/gateway/control.ts";
import { startRouter } from "../src/gateway/router.ts";
import { type GatewayState, Handover } from "../src/gateway/handover.ts";
import { type CronJob as SchedulerCronJob, CronScheduler, type Deliverer } from "../src/cron/scheduler.ts";
import { listCachedDocs, resolveDocStoreRoot } from "../src/docs-view.ts";
import { DocSyncService } from "../src/docs/service.ts";
import { hasDocSyncConfigured, loadSyncHealth, runDocSyncCycle } from "../src/docs/sync.ts";
import { openDatabase } from "../src/db/database.ts";
import { desktopManager, DesktopReaper } from "../src/desktops/reaper.ts";
import { runSetup } from "../src/desktops/setup.ts";
import { describeTarget, migrate } from "../src/migrate/migrator.ts";
import type { SessionStore } from "../src/db/sessions.ts";
import { type ActiveTurnSnapshot, type AgentRuntimeFacade, NakoRuntime, type TurnSink } from "../src/runtime.ts";
import type { ProcessExit } from "../src/tools/terminal.ts";
import { buildTraceReport, callGroups, type CallRow, callRows, type TraceReport } from "../src/trace-report.ts";
import { createApi } from "../src/server/api.ts";
import { SkillsStore } from "../src/skills/store.ts";
import { DiscordTransport, type DiscordSession } from "../src/transports/discord.ts";
import { ACCESS_LISTS, type AccessList } from "../src/db/access.ts";
import { type BackendMethod, type HubCall, PortalLink } from "../src/transports/portal-link.ts";
import { SlackTransport } from "../src/transports/slack.ts";
import { backfillSlack } from "../src/backfill/slack.ts";
import { SecretsVault } from "../src/vault/vault.ts";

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
  config show | get <path> | set <path> [<value>] [--string] | unset <path> | migrate [--all] [--force]   [--profile <name>]   read, edit, or migrate profile settings in the database
  slack backfill [--channel <id>]... [--dry-run] [--pace <seconds>] [--profile <name>]   rebuild the gateway log from Slack history for chats the bot posted in; safe to rerun; one call every 3s unless --pace says otherwise
  profile list | create <name>
  status
  auth

The home is $NAKO_BUN_HOME or ~/.nako-bun. secret set reads the value from stdin.`;

class UsageError extends Error {}

function fail(message: string): never {
  throw new UsageError(message);
}

/** The runtime database: NAKO_DATABASE_URL, else the default profile's `database.url`, else `<home>/state.db`. */
function databaseTarget(root: string): string {
  return resolveDatabaseTarget(root);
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

function forceStop(runtime: NakoRuntime): void {
  console.log("shutdown: stopping running tools now");
  runtime.forceDrain();
}

/** Sends a message to a platform's chat, as the send_message tool asks. */
function messageSender(deliverers: Record<string, Deliverer>, portalLink: () => PortalLink | null, slackLink: () => SlackTransport | null) {
  return async (args: { target: string; message: string; blocks?: Array<Record<string, unknown>>; platform?: string; chatId?: string }) => {
    const raw = args.target.trim();
    const resolved = raw === "origin" && args.platform ? `${args.platform}${args.chatId ? `:${args.chatId}` : ""}` : raw;
    const colon = resolved.indexOf(":");
    const platform = colon === -1 ? resolved : resolved.slice(0, colon);
    const rest = colon === -1 ? null : resolved.slice(colon + 1) || null;
    const portal = portalLink();
    if (platform === "portal") {
      if (!portal) throw new Error("Portal isn't connected");
      const chat = await portal.post(rest ?? "inbox", args.message);
      return { ok: true, platform: "portal", chat_id: chat };
    }
    const deliver = deliverers[platform];
    if (!deliver) throw new Error(`${platform} isn't connected`);
    const threadColon = platform === "slack" && rest ? rest.indexOf(":") : -1;
    const chatId = threadColon > 0 && rest ? rest.slice(0, threadColon) : rest;
    const threadId = threadColon > 0 && rest ? rest.slice(threadColon + 1) : null;
    const slack = platform === "slack" ? slackLink() : null;
    if (slack) {
      // Straight to the connector, so the caller gets the ts values it needs to edit the message later.
      const ts = await slack.send(chatId, args.message, threadId, args.blocks);
      return { ok: true, platform, chat_id: chatId, ts };
    }
    await deliver({ platform, chatId, threadId }, args.message, {
      id: "send_message",
      schedule: { kind: "once", run_at: new Date().toISOString() },
    });
    return { ok: true, platform, chat_id: chatId };
  };
}

/** Tells a chat its background job ended: the notice joins a running turn, or starts one. A chat with nowhere to reply (a cron run) is skipped. */
function tellChat(runtime: NakoRuntime, resumeSink: (platform: string, chatId: string) => TurnSink | undefined, exit: ProcessExit): void {
  const { platform, chatId, text } = exit;
  const sink = platform && chatId ? resumeSink(platform, chatId) : undefined;
  if (!platform || !chatId || !sink) return;
  runtime.handleInbound({ platform, chatId, profile: exit.profile, text, trigger: "process", sender: { type: "process", id: exit.processId } }, sink)
    .catch((error: unknown) => console.error(`terminal: couldn't tell ${chatId} its process ended`, error));
}

/** A retiring Nako still runs the tools of the turns it kept, so their processes are read there. */
function readProcessesFromOwner(facade: AgentRuntimeFacade, ownerOf: (session: string) => Endpoint | null): AgentRuntimeFacade {
  const processes = facade.processes?.bind(facade);
  const processLog = facade.processLog?.bind(facade);
  facade.processes = async (profile, session) => {
    const owner = ownerOf(session);
    return owner ? (await callEndpoint(owner, "processes", profile, session)) as unknown[] : (processes?.(profile, session) ?? []);
  };
  facade.processLog = async (profile, session, proc, lines) => {
    const owner = ownerOf(session);
    return owner ? callEndpoint(owner, "processLog", profile, session, proc, lines) : (processLog?.(profile, session, proc, lines) ?? null);
  };
  return facade;
}

type TransportOptions = {
  values: { "no-portal"?: boolean; "no-discord"?: boolean; "no-slack"?: boolean };
  env: Record<string, string | undefined>;
  profile: string;
  portalDir: string;
  deliverers: Record<string, Deliverer>;
  gatewayState: () => GatewayState;
  activeTurns: () => Promise<ActiveTurnSnapshot[]>;
  handoff: () => Promise<GatewayState>;
};

/** Builds the configured transports without connecting them; only the newest Nako connects. */
function makeTransports(runtime: NakoRuntime, options: TransportOptions) {
  const { values, env, profile, portalDir, deliverers } = options;
  let portal: PortalLink | null = null;
  if (!values["no-portal"]) {
    const link = new PortalLink(runtime, { portalDir, localUrl: env.NAKO_ROUTER_URL, token: env.NAKO_ROUTER_KEY, gatewayState: options.gatewayState, activeTurns: options.activeTurns, handoff: options.handoff });
    if (link.target()) {
      portal = link;
      deliverers.portal = async (to, text) => {
        await link.post(to.chatId ?? "inbox", text);
      };
    } else {
      console.log("portal: the portal dir has no local-url or local-token; not connecting");
    }
  }

  let discord: DiscordTransport | null = null;
  if (!values["no-discord"] && env.DISCORD_BOT_TOKEN) {
    const transport = new DiscordTransport(runtime, {
      token: env.DISCORD_BOT_TOKEN,
      homeChannel: env.DISCORD_HOME_CHANNEL ?? null,
      profile,
    });
    discord = transport;
    deliverers.discord = (to, text) => transport.deliver(to.chatId, text);
    runtime.gatewayView.nameChannels("discord", (channel) => transport.channelName(channel));
  }

  let slack: SlackTransport | null = null;
  if (!values["no-slack"] && env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN) {
    const transport = new SlackTransport(runtime, {
      botToken: env.SLACK_BOT_TOKEN,
      appToken: env.SLACK_APP_TOKEN,
      homeChannel: env.SLACK_HOME_CHANNEL ?? null,
      homeThread: env.SLACK_HOME_CHANNEL_THREAD_ID ?? null,
      profile,
      live: async () => slackSettings(await runtime.config.get(profile)),
    });
    slack = transport;
    deliverers.slack = (to, text) => transport.deliver(to.chatId, text, to.threadId);
    runtime.gatewayView.nameChannels("slack", (channel) => transport.channelName(channel));
  }

  return { portal, discord, slack };
}

function serveOptions(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      profile: { type: "string" },
      port: { type: "string" },
      "no-portal": { type: "boolean" },
      "no-cron": { type: "boolean" },
      "no-doc-sync": { type: "boolean" },
      "no-discord": { type: "boolean" },
      "no-slack": { type: "boolean" },
      "no-mcp": { type: "boolean" },
      "portal-dir": { type: "string" },
    },
  });
  return values;
}

function runRouter(rest: string[]) {
  const { port, "portal-dir": portalDir } = serveOptions(rest);
  const root = getRootHome();
  startRouter(root, resolve(portalDir ?? join(root, "nako-portal")), Number(port ?? 8650), import.meta.path, rest);
}

// The 0.3.12 updater launches the selected release with its existing `serve`
// argv, not the newly installed unit's argv. Keep `serve` compatible on rollback.
function startService(argv: string[]) {
  const managed = process.platform === "linux" && process.env.NOTIFY_SOCKET && process.env.INVOCATION_ID;
  if (managed && !process.env.NAKO_ROUTER_URL && !argv.includes("--no-portal")) {
    const dir = serveOptions(argv)["portal-dir"] ?? join(getRootHome(), "nako-portal");
    if (existsSync(join(dir, "local-url")) && existsSync(join(dir, "local-token"))) return runRouter(argv);
  }
  return serve(argv);
}

function makeDocSyncServices(
  runtime: NakoRuntime,
  disabled: boolean,
  sendMessage: ReturnType<typeof messageSender>,
): Map<string, DocSyncService> {
  const services = new Map<string, DocSyncService>();
  if (disabled) return services;
  for (const prof of runtime.profiles()) {
    services.set(
      prof,
      new DocSyncService({
        profile: prof,
        profileHome: runtime.profileHome(prof),
        config: () => runtime.config.get(prof),
        onAlert: async (message, target) => {
          try {
            await sendMessage({ target, message });
          } catch {
            console.warn(`docs: ${message}`);
          }
        },
      }),
    );
  }
  return services;
}

function startBackgroundServices(schedulers: Map<string, CronScheduler>, docSyncServices: Map<string, DocSyncService>): void {
  for (const scheduler of schedulers.values()) scheduler.start();
  if (schedulers.size) {
    const enabled = [...schedulers.values()].reduce((n, s) => n + s.listJobs().filter((j) => j.enabled !== false).length, 0);
    console.log(`cron: ${enabled} enabled jobs across ${schedulers.size} profile(s)`);
  }
  for (const docSync of docSyncServices.values()) docSync.start();
  const configuredDocs = [...docSyncServices.values()].filter((s) => hasDocSyncConfigured(s.profileHome)).length;
  if (configuredDocs > 0) console.log(`docs: background sync enabled for ${configuredDocs} profile(s)`);
}

function stopBackgroundServices(schedulers: Map<string, CronScheduler>, docSyncServices: Map<string, DocSyncService>): void {
  for (const scheduler of schedulers.values()) scheduler.stop();
  for (const docSync of docSyncServices.values()) docSync.stop();
}

async function serve(argv: string[]) {
  const values = serveOptions(argv);
  const root = getRootHome();
  const profile = validateProfileName(values.profile ?? "default");
  const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? "8650");
  ensureProfileDirs(getProfileHome(profile, root));
  const portalDir = values["portal-dir"] ? resolve(values["portal-dir"]) : join(root, "nako-portal");
  const routed = Boolean(process.env.NAKO_ROUTER_URL);
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(databaseTarget(root)), profile });
  const profileHome = runtime.profileHome(profile);
  const env: Record<string, string | undefined> = { ...loadProfileEnv(profileHome), ...process.env };
  const deliverers: Record<string, Deliverer> = {};
  await seedAccess(runtime, profile, env);
  const schedulers = new Map<string, CronScheduler>();
  const directory = resolve(import.meta.dir, "..");
  const build = readBuildInfo();

  const sendMessage = messageSender(deliverers, () => portal, () => slack);
  const docSyncServices = makeDocSyncServices(runtime, Boolean(values["no-doc-sync"]), sendMessage);
  const desktopReaper = new DesktopReaper({ profileHome, rootHome: root, store: runtime.store, config: () => runtime.config.get(profile) });

  const makeScheduler = (prof: string): CronScheduler => {
    const home = runtime.profileHome(prof);
    const skills = new SkillsStore(home);
    return new CronScheduler({
      profileHome: home,
      deliverers,
      loadSkill: (name) => skills.view(name)?.content ?? null,
      onAttachToSession: async (target, text) => {
        // Portal already saved the message when it delivered it.
        if (!target.chatId || target.platform === "portal") return;
        const chat = await runtime.findChat(target.platform, target.chatId, prof);
        if (chat) await runtime.store.appendMessage({ sessionId: chat.id, role: "assistant", content: text });
      },
      run: async (job, prompt) => {
        const out = await runtime.handleInbound({
          platform: "cron",
          chatId: `${job.id}:${Date.now()}`,
          sender: { type: "cron", id: job.id },
          title: job.name ?? job.id,
          text: prompt,
          profile: prof,
          workdir: job.workdir ?? undefined,
          preset: job.preset ?? undefined,
          model: job.model ?? undefined,
          provider: job.provider ?? undefined,
          enabledToolsets: job.enabled_toolsets ?? undefined,
          reasoningEffort: job.reasoning_effort ?? undefined,
        });
        return { text: out.text, ok: out.outcome === "success" };
      },
      skip: (id) => handover.cronElsewhere(id),
    });
  };

  const facade = createAgentFacade(runtime, {
    connectMcp: !values["no-mcp"],
    portalDir,
    onSendMessage: sendMessage,
    slackActions: () => slack,
    runCronJob: (job, ctx) => (schedulers.get(ctx.profileName) ?? makeScheduler(ctx.profileName)).runJob(job as unknown as SchedulerCronJob),
    // A retired Nako not running that chat's turn passes the notice to the newest one, so two Nakos never run one chat.
    onProcessExit: (exit) => {
      if (!handover.retired || runtime.turns().some((turn) => turn.session === exit.sessionId)) return tellChat(runtime, resumeSink, exit);
      handover.toNewest("processExit", exit).catch((error: unknown) => console.error(`terminal: couldn't pass ${exit.processId}'s exit to the newest Nako`, error));
    },
  });
  runtime.facade = readProcessesFromOwner(facade, (session) => handover.ownerOf(session));

  // Network ingress and the cron clock belong to the newest Nako of a handover chain only.
  let unlock: (() => void) | null = null;
  let listening = false;
  let dialed = false;
  const takeIngress = async (session: DiscordSession | null) => {
    unlock = lockSupervisor(root);
    if (!routed) listen(port);
    console.log(`api: http://127.0.0.1:${apiApp.server?.port}/api (token in ${join(root, "api-token")})`);
    startBackgroundServices(schedulers, docSyncServices);
    desktopReaper.start();
    if (slack) {
      slack.start().catch((error: unknown) => console.error("slack: couldn't start", error));
      console.log("slack: connecting");
    }
    if (discord) {
      discord.resume(session);
      console.log(session ? "discord: resuming the session" : "discord: connecting");
    }
    if (portal && !routed) {
      if (dialed) portal.relayTo(null);
      else portal.start();
      dialed = true;
      console.log(`portal: dialing ${new URL(portal.target()!.url).origin}`);
    }
  };
  const dropIngress = async (relay: NonNullable<PortalLink["relay"]>) => {
    stopBackgroundServices(schedulers, docSyncServices);
    desktopReaper.stop();
    if (listening && !routed) { await apiApp.stop(); listening = false; }
    slack?.stop();
    const session = discord?.suspend() ?? null;
    if (!routed) portal?.relayTo(relay);
    unlock?.();
    unlock = null;
    console.log("handover: the new release took over; finishing the turns still running here");
    return session;
  };

  let shutdown: (code: number) => Promise<void>;
  const handover = new Handover({
    root, directory, build, runtime, takeIngress, dropIngress,
    prepare: routed ? async () => {
      if (!portal) throw new Error("Router requires Portal");
      listen(0);
      portal.start();
      await portal.waitConnected();
      await portal.call("router_prepare", apiApp.server?.port);
    } : undefined,
    commit: routed ? async () => { await portal?.call("router_commit", handover.state()); } : undefined,
    endpoint: () => control.endpoint,
    publish: () => control.publish(),
    cronRunning: () => [...schedulers.values()].flatMap((s) => s.running()),
    changed: (state) => portal?.gatewayChanged(state),
    stop: (code) => void shutdown(code),
  });
  const { portal, discord, slack } = makeTransports(runtime, {
    values, env, profile, portalDir, deliverers,
    gatewayState: () => handover.state(), activeTurns: () => handover.activePortalTurns(), handoff: () => handover.handoff(directory, true),
  });

  if (!values["no-cron"]) for (const prof of runtime.profiles()) schedulers.set(prof, makeScheduler(prof));

  const apiApp = createApi(runtime, {
    token: ensureApiToken(root),
    status: {
      portal: () => portal?.connected ?? false,
      discord: () => discord !== null,
      slack: () => slack !== null,
      cronJobs: () => [...schedulers.values()].reduce((sum, s) => sum + s.listJobs().length, 0),
    },
  });

  function listen(apiPort: number) {
    apiApp.listen({ hostname: "127.0.0.1", port: apiPort });
    listening = true;
  }

  const control = await serveControl(root, (dir) => handover.handoff(dir), {
    // Portal calls an older Nako still received; this one answers them.
    backend: (method: BackendMethod, args: unknown[]) => {
      if (!portal) throw new Error("Portal isn't connected");
      return (portal.methods()[method] as (...a: unknown[]) => unknown)(...args);
    },
    ...handover.methods(),
    // A background job an older Nako started ended in a chat that Nako no longer runs.
    processExit: (exit: ProcessExit) => tellChat(runtime, resumeSink, exit),
    // A retiring Nako's Portal calls, sent through this one's link.
    hub: async (method: HubCall, args: unknown[]) => {
      if (!portal) throw new Error("Portal isn't connected");
      await Promise.race([portal.waitConnected(), Bun.sleep(10_000)]);
      return portal.call(method, ...args);
    },
  });
  try { await handover.begin(); }
  catch (error) { await control.close(); throw error; }

  const resumeSink = (platform: string, chatId: string, replyThread?: string | null) =>
    platform === "portal" ? portal?.sinkFor(chatId) : platform === "slack" ? slack?.resumeSink(chatId, replyThread) : platform === "discord" ? discord?.resumeSink(chatId) : undefined;
  void (async () => {
    if (portal) await Promise.race([portal.waitConnected(), Bun.sleep(30_000)]);
    const resumed = await runtime.resumePaused(resumeSink);
    if (resumed.length > 0) console.log(`resume: continuing ${resumed.length} turn(s) a restart paused: ${resumed.join(", ")}`);
  })();

  // A stop waits for running turns to finish their tool calls, then saves them to continue on the
  // next start. A second signal stops the tools right away; they are still saved to continue. The
  // newest Nako also stops the retiring ones the same way, since stopping the service stops it only.
  const drainMs = z.coerce.number().int().min(0).parse(env.NAKO_DRAIN_TIMEOUT_S ?? "1800") * 1000;
  let stopping = false;
  shutdown = async (code: number) => {
    if (stopping) return forceStop(runtime);
    stopping = true;
    if (portal && !handover.retired) portal.queueRelease(nextServiceRelease());
    stopBackgroundServices(schedulers, docSyncServices);
    desktopReaper.stop();
    console.log("shutdown: waiting for running turns to finish their tool calls");
    const [{ paused, forced }] = await Promise.all([runtime.drain(drainMs), handover.stopRetiring()]);
    console.log(`shutdown: ${paused} turn(s) saved to continue${forced > 0 ? `, ${forced} had tools stopped at the time limit` : ""}`);
    await control.close();
    await portal?.stop();
    slack?.stop();
    discord?.stop();
    if (listening) await apiApp.stop();
    await runtime.close();
    unlock?.();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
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

function ms(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

function attrText(attrs: string | null): string {
  if (!attrs) return "";
  return Object.entries(JSON.parse(attrs) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join(" ");
}

function pct(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

type CallFilters = { session?: string; source?: string; days?: string; tool?: string; "min-ms"?: string; failed?: boolean; waiting?: boolean };

/** The tool calls of recent turns that pass the command's filters, slowest first. */
async function selectCalls(store: SessionStore, filters: CallFilters): Promise<CallRow[]> {
  const days = z.coerce.number().positive().parse(filters.days ?? "7");
  const minMs = z.coerce.number().min(0).parse(filters["min-ms"] ?? "0");
  const turns = await store.listTraces({ sessionId: filters.session, source: filters.source, since: Date.now() / 1000 - days * 86_400, limit: 1_000_000 });
  const rows = callRows(turns, await store.traceSpans(turns.map((t) => t.id)));
  return rows.filter((row) => row.ms >= minMs && (!filters.tool || row.tool === filters.tool) && (!filters.failed || row.failed) && (!filters.waiting || row.waitingOn !== undefined));
}

function printCalls(rows: CallRow[], options: { group: boolean; json: boolean; limit: number }): void {
  if (options.group) {
    const groups = callGroups(rows).slice(0, options.limit);
    if (options.json) return console.log(JSON.stringify(groups));
    return printTable([
      ["TOOL", "CALLS", "FAILED", "TOTAL", "P50", "P90", "COMMAND SHAPE"],
      ...groups.map((g) => [g.tool, String(g.calls), String(g.failed), `${(g.time.total / 60_000).toFixed(1)}m`, ms(g.time.p50), ms(g.time.p90), g.shape]),
    ]);
  }
  const shown = rows.slice(0, options.limit);
  if (options.json) return console.log(JSON.stringify(shown));
  printTable([
    ["TURN", "WHEN", "TOOL", "TIME", "RESULT", "WHAT IT RAN"],
    ...shown.map((r) => [String(r.turn), when(r.at), r.tool, ms(r.ms),
      [r.failed ? `failed${r.errorKind ? ` (${r.errorKind})` : ""}` : "ok", r.waitingOn ? `waited: ${r.waitingOn}` : ""].filter(Boolean).join(", "), r.detail.replaceAll(/\s+/g, " ").slice(0, 110)]),
  ]);
}

function printTraceReport(report: TraceReport, days: number): void {
  console.log(`${report.turns} turns in the last ${days} day(s): ${ms(report.turnTime.p50)} median, ${ms(report.turnTime.p90)} p90, ${(report.turnTime.total / 3_600_000).toFixed(1)}h total`);
  console.log("\nWHERE A TURN'S TIME GOES");
  printTable([
    ["PHASE", "SHARE", "TOTAL", "P50/TURN", "P90/TURN"],
    ...report.phases.map((p) => [p.phase, pct(p.share), `${(p.total / 60_000).toFixed(1)}m`, ms(p.perTurn.p50), ms(p.perTurn.p90)]),
  ]);
  console.log("\nBY CHAT TYPE AND MODEL (first reply = turn start to the model's first output)");
  printTable([
    ["SOURCE", "MODEL", "TURNS", "TURN P50", "TURN P90", "FIRST REPLY P50", "FIRST REPLY P90"],
    ...report.groups.map((g) => [g.source, g.model, String(g.turn.count), ms(g.turn.p50), ms(g.turn.p90), ms(g.firstToken.p50), ms(g.firstToken.p90)]),
  ]);
  console.log("\nTASKS (a request plus the turns that only continue it)");
  printTable([
    ["SOURCE", "TASKS", "START TO END P50", "P90", "WORKING P50", "P90", "TURNS P90"],
    ...report.tasks.map((t) => [t.source, String(t.wall.count), ms(t.wall.p50), ms(t.wall.p90), ms(t.working.p50), ms(t.working.p90), String(t.turns.p90)]),
  ]);
  if (report.waits.length) {
    console.log("\nSLEEPING AND POLLING (tool calls that only waited)");
    printTable([
      ["WAITED ON", "CALLS", "TOTAL", "P50", "P90"],
      ...report.waits.map((w) => [w.on, String(w.calls), `${(w.time.total / 60_000).toFixed(1)}m`, ms(w.time.p50), ms(w.time.p90)]),
    ]);
  }
  const scans = report.skillSearchTimeouts;
  console.log(`\nDisk-wide skill searches that timed out (identifiable commands): ${scans.count}, ${(scans.total / 60_000).toFixed(1)}m`);
  console.log("\nTOOL CALLS THAT FAILED (arguments = a badly formed call, exit = a command or script failed, upstream = an outside service, tool = the tool reported an error)");
  for (const t of report.tools.filter((tool) => tool.failed > 0)) {
    const kinds = Object.entries(t.kinds).toSorted((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind} ${n}`).join(", ");
    console.log(`${t.tool}: ${t.failed} of ${t.calls} (${pct(t.failed / t.calls)}): ${kinds}`);
    for (const r of t.reasons) console.log(`    ${r.count}x ${r.reason}`);
  }
}

async function traceCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      session: { type: "string" }, limit: { type: "string" }, days: { type: "string" }, source: { type: "string" }, tool: { type: "string" },
      "min-ms": { type: "string" }, failed: { type: "boolean" }, waiting: { type: "boolean" }, group: { type: "boolean" }, json: { type: "boolean" },
    },
  });
  const [sub = "list", id] = positionals;
  await withRuntime(undefined, async (runtime) => {
    const store = runtime.store;
    if (sub === "report") {
      const days = z.coerce.number().positive().parse(values.days ?? "7");
      const turns = await store.listTraces({ sessionId: values.session, source: values.source, since: Date.now() / 1000 - days * 86_400, limit: 1_000_000 });
      if (turns.length === 0) return console.log("no traced turns in that window");
      return printTraceReport(buildTraceReport(turns, await store.traceSpans(turns.map((t) => t.id))), days);
    }
    if (sub === "calls") return printCalls(await selectCalls(store, values), { group: Boolean(values.group), json: Boolean(values.json), limit: z.coerce.number().int().positive().parse(values.limit ?? "40") });
    if (sub === "show") {
      const turnId = z.coerce.number().int().positive().parse(id);
      const turn = (await store.db.selectFrom("turn_traces").selectAll().where("id", "=", turnId).executeTakeFirst()) ?? fail(`No traced turn ${turnId}`);
      console.log(`turn ${turn.id}  ${when(Number(turn.started_at))}  ${turn.session_id}  ${ms(Number(turn.duration_ms))}  ${turn.status ?? turn.outcome}  ${turn.provider ?? ""}/${turn.model ?? ""}`);
      console.log(`  ${turn.rounds} rounds, ${turn.history_messages} history messages, ${turn.input_tokens} in / ${turn.output_tokens} out tokens, ${turn.cache_read_tokens} cache read, loop lag max ${ms(Number(turn.max_loop_lag_ms))}${turn.error ? `\n  error: ${turn.error}` : ""}`);
      printTable((await store.traceSpans([turnId])).map((s) => [
        `  r${s.round}`, `+${ms(s.start_ms)}`, s.name, ms(s.duration_ms), s.count > 1 ? `x${s.count} max ${ms(s.max_ms ?? 0)}` : "", attrText(s.attrs),
      ]));
      return;
    }
    const limit = z.coerce.number().int().positive().parse(values.limit ?? (sub === "summary" ? "200" : "20"));
    const turns = await store.listTraces({ sessionId: values.session, limit });
    if (turns.length === 0) {
      console.log("no traced turns yet");
      return;
    }
    if (sub === "list") {
      printTable([
        ["TURN", "WHEN", "SESSION", "TIME", "ROUNDS", "MSGS", "STATUS", "MODEL"],
        ...turns.toReversed().map((t) => [String(t.id), when(t.started_at), t.session_id, ms(t.duration_ms), String(t.rounds), String(t.history_messages), t.status ?? t.outcome, t.model ?? ""]),
      ]);
      return;
    }
    if (sub !== "summary") fail("trace [list|summary|report|calls|show <turn>] [--session <id>] [--limit <n>]");
    const spans = await store.traceSpans(turns.map((t) => t.id));
    const turnTime = turns.reduce((n, t) => n + t.duration_ms, 0);
    const steps = new Map<string, { durations: number[]; total: number; count: number }>();
    for (const s of spans) {
      const step = steps.get(s.name) ?? { durations: [], total: 0, count: 0 };
      step.durations.push(s.duration_ms / s.count);
      step.total += s.duration_ms;
      step.count += s.count;
      steps.set(s.name, step);
    }
    const lags = turns.map((t) => t.max_loop_lag_ms).toSorted((a, b) => a - b);
    console.log(`${turns.length} turns, ${ms(turnTime)} total, ${ms(turnTime / turns.length)} average, worst event-loop stall ${ms(lags.at(-1) ?? 0)}`);
    printTable([
      ["STEP", "SHARE", "CALLS", "P50", "P90", "MAX"],
      ...[...steps.entries()]
        .toSorted((a, b) => b[1].total - a[1].total)
        .map(([name, st]) => {
          const sorted = st.durations.toSorted((a, b) => a - b);
          return [name, `${((st.total / turnTime) * 100).toFixed(1)}%`, String(st.count), ms(percentile(sorted, 0.5)), ms(percentile(sorted, 0.9)), ms(sorted.at(-1) ?? 0)];
        }),
    ]);
  });
}

/** What a script piped in, minus its last newline; nothing at a terminal. */
async function pipedText(): Promise<string> {
  return (process.stdin.isTTY ? "" : await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
}

/** Rebuilds the gateway log from Slack history; progress goes to stderr, the totals to stdout. */
async function slackBackfill(runtime: NakoRuntime, botToken: string, values: { profile?: string; channel?: string[]; "dry-run"?: boolean; pace?: string }): Promise<void> {
  const dryRun = values["dry-run"] ?? false;
  const pace = values.pace === undefined ? undefined : Number(values.pace);
  if (pace !== undefined && !(pace >= 0)) fail("--pace takes seconds between calls, like 3");
  const counts = await backfillSlack({ store: runtime.store, profile: values.profile ?? "default", botToken, channels: values.channel, dryRun, pace,
    progress: (line) => console.error(line) });
  console.log(JSON.stringify({ ok: true, dry_run: dryRun, ...counts }));
}

/** The first start after access moved into the database copies the old .env and config lists in. */
async function seedAccess(runtime: NakoRuntime, profile: string, env: Record<string, string | undefined>): Promise<void> {
  return runtime.access.seed(profile, {
    "slack-users": envList(env.SLACK_ALLOWED_USERS),
    "slack-admins": slackSettings(await runtime.config.get(profile)).adminUsers,
    "discord-users": envList(env.DISCORD_ALLOWED_USERS),
    "discord-owners": envList(env.DISCORD_OWNER_USERS),
  });
}

function parseConfigValue(raw: string, forceString: boolean): unknown {
  if (forceString) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Reads, edits, or migrates profile settings stored in the runtime database. */
async function configCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      profile: { type: "string" },
      all: { type: "boolean" },
      force: { type: "boolean" },
      string: { type: "boolean" },
    },
  });
  const [sub = "show", path, ...rest] = positionals;
  const profile = validateProfileName(values.profile ?? "default");
  await withRuntime(profile, async (runtime) => {
    if (sub === "show") {
      console.log(JSON.stringify(await runtime.config.get(profile), null, 2));
      return;
    }
    if (sub === "get") {
      if (!path) fail("config get <path>");
      const value = getConfigPath(await runtime.config.get(profile), path);
      if (value === undefined) fail(`Config path "${path}" is not set`);
      console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
      return;
    }
    if (sub === "set") {
      if (!path) fail("config set <path> [<value>]");
      const raw = rest.length > 0 ? rest.join(" ") : !process.stdin.isTTY ? await pipedText() : fail("config set <path> <value>");
      const value = parseConfigValue(raw, Boolean(values.string));
      await runtime.config.update(profile, (draft) => setConfigPath(draft, path, value));
      console.log(JSON.stringify({ ok: true, profile, path, value }));
      return;
    }
    if (sub === "unset") {
      if (!path) fail("config unset <path>");
      let removed = false;
      await runtime.config.update(profile, (draft) => {
        const res = unsetConfigPath(draft, path);
        removed = res.removed;
        return res.config;
      });
      console.log(JSON.stringify({ ok: true, profile, path, removed }));
      return;
    }
    if (sub === "migrate") {
      const targets = values.all ? runtime.profiles() : [profile];
      const results = [];
      for (const target of targets) {
        results.push(await runtime.config.migrateFromYaml(target, { force: Boolean(values.force) }));
      }
      console.log(JSON.stringify({ ok: true, results }, null, 2));
      return;
    }
    fail(`Unknown config command "${sub}". Use show, get, set, unset, or migrate.`);
  });
}

/** Shows or changes who may talk to Nako; the running gateway sees it on the next message. */
async function accessCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { profile: { type: "string" } } });
  const [sub = "list", list, ...ids] = positionals;
  const profile = validateProfileName(values.profile ?? "default");
  await withRuntime(profile, async (runtime) => {
    if (sub === "list") {
      printTable([["list", "ids"], ...await Promise.all((Object.keys(ACCESS_LISTS) as AccessList[]).map(async (l) => [l, (await runtime.access.get(profile, l)).join(",") || "-"]))]);
      return;
    }
    if (sub !== "add" && sub !== "remove") fail(`Unknown access command "${sub}"`);
    if (!list || !(list in ACCESS_LISTS) || ids.length === 0) fail(`access ${sub} <${Object.keys(ACCESS_LISTS).join("|")}> <id>...`);
    const next = await runtime.access[sub](profile, list as AccessList, ids);
    console.log(JSON.stringify({ ok: true, list, ids: next }));
  });
}

/** Virtual desktops: the clean-machine setup check, and listing, opening, stopping and purging them. */
async function desktopCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { profile: { type: "string" }, install: { type: "boolean" }, "no-test": { type: "boolean" } } });
  const [sub = "list", name] = positionals;
  const profile = validateProfileName(values.profile ?? "default");
  const root = getRootHome();
  const cfg = await withRuntime(profile, (runtime) => runtime.config.get(profile));
  const manager = desktopManager(cfg, root);
  if (sub === "setup") {
    const report = await runSetup(manager, { install: Boolean(values.install), test: !values["no-test"], log: (line) => console.log(line) });
    if (report.checks.some((c) => !c.ok) || report.test?.ok === false) process.exitCode = 1;
    return;
  }
  if (sub === "list") {
    const rows = await manager.statuses();
    printTable([["name", "state", "owner", "since", "viewer", "cdp"], ...rows.map((d) => [d.name + (d.pinned ? " (pinned)" : ""), d.state, d.owner ?? "-", when(d.since), d.viewer, d.cdp])]);
    return;
  }
  if (!name) fail(`desktop ${sub} <name>`);
  if (sub === "open") console.log(JSON.stringify(await manager.open(name, null), null, 2));
  else if (sub === "stop") await manager.stop(name);
  else if (sub === "purge") await manager.purge(name);
  else if (sub === "pin" || sub === "unpin") manager.setPinned(name, sub === "pin");
  else fail(`Unknown desktop command "${sub}"`);
}

/** Posts, edits, deletes or downloads in Slack through the same connector the gateway uses, for scripts. */
async function slackCommand(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { profile: { type: "string" }, file: { type: "string", multiple: true }, blocks: { type: "string" }, dir: { type: "string" }, "no-previews": { type: "boolean" },
      channel: { type: "string", multiple: true }, "dry-run": { type: "boolean" }, pace: { type: "string" } },
  });
  const home = getProfileHome(validateProfileName(values.profile ?? "default"), getRootHome());
  const env: Record<string, string | undefined> = { ...loadProfileEnv(home), ...process.env };
  if (!env.SLACK_BOT_TOKEN) fail("SLACK_BOT_TOKEN isn't set for this profile");
  if (sub === "backfill") {
    await withRuntime(values.profile, (runtime) => slackBackfill(runtime, env.SLACK_BOT_TOKEN!, values));
    return;
  }
  const blocks = values.blocks ? z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(readFileSync(values.blocks, "utf8"))) : undefined;
  await withRuntime(values.profile, async (runtime) => {
    const slack = new SlackTransport(runtime, { botToken: env.SLACK_BOT_TOKEN!, appToken: env.SLACK_APP_TOKEN ?? "", homeChannel: env.SLACK_HOME_CHANNEL ?? null });
    const [target, ts] = positionals;
    if (sub === "post") {
      if (!target) fail("slack post <channel>[:<thread_ts>] [--file <path>]... [--blocks <json>] [--no-previews] < message");
      const message = [await pipedText(), ...(values.file ?? []).map((p) => `MEDIA:${resolve(p)}`)].filter(Boolean).join("\n");
      if (!message.trim() && !blocks?.length) fail("Nothing to post: pipe the message on stdin");
      console.log(JSON.stringify({ ok: true, ts: await slack.send(target, message, null, blocks, values["no-previews"] ?? false) }));
    } else if (sub === "edit") {
      if (!target || !ts) fail("slack edit <channel> <ts> [--blocks <json>] < message");
      await slack.update(target, ts, await pipedText(), blocks);
      console.log(JSON.stringify({ ok: true, ts }));
    } else if (sub === "delete") {
      if (!target || !ts) fail("slack delete <channel> <ts>");
      await slack.remove(target, ts);
      console.log(JSON.stringify({ ok: true, ts }));
    } else if (sub === "download") {
      if (!target) fail("slack download <file id or url> [--dir <dir>]");
      console.log(JSON.stringify({ ok: true, path: await slack.downloadFile(target, resolve(values.dir ?? ".")) }));
    } else {
      fail(`Unknown slack command "${sub ?? ""}"`);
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

async function cronCommand(argv: string[]): Promise<void> {
  const [sub = "list", ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { profile: { type: "string" } },
  });
  const root = getRootHome();
  const profile = validateProfileName(values.profile ?? "default");
  const home = getProfileHome(profile, root);
  if (sub === "list") {
    const scheduler = new CronScheduler({ profileHome: home, run: () => Promise.resolve({ text: "", ok: true }) });
    for (const job of scheduler.listJobs()) {
      const state = job.enabled === false || job.state === "paused" ? "paused" : (job.state ?? "on");
      const sched = job.schedule.kind === "cron" ? job.schedule.expr : job.schedule.kind === "interval" ? `every ${job.schedule.minutes}m` : job.schedule.run_at;
      console.log(`${job.id}  ${state.padEnd(9)} ${sched.padEnd(22)} ${job.name ?? ""}`);
    }
    return;
  }
  const target = positionals[0];
  if (!target) fail(`cron ${sub} <id-or-name>`);
  if (sub === "pause" || sub === "resume") {
    const scheduler = new CronScheduler({ profileHome: home, run: () => Promise.resolve({ text: "", ok: true }) });
    const updated = scheduler.setJobEnabled(target, sub === "resume");
    console.log(`${updated.id} (${updated.name ?? ""}) -> ${updated.state}`);
    return;
  }
  if (sub === "run") {
    await withRuntime(profile, async (runtime) => {
      runtime.facade = createAgentFacade(runtime, { connectMcp: false });
      const skills = new SkillsStore(home);
      const scheduler = new CronScheduler({
        profileHome: home,
        loadSkill: (name) => skills.view(name)?.content ?? null,
        run: async (job, prompt) => {
          const out = await runtime.handleInbound({
            platform: "cron",
            chatId: `${job.id}:${Date.now()}`,
            sender: { type: "cron", id: job.id },
            title: job.name ?? job.id,
            text: prompt,
            profile,
            workdir: job.workdir ?? undefined,
            preset: job.preset ?? undefined,
            model: job.model ?? undefined,
            provider: job.provider ?? undefined,
            enabledToolsets: job.enabled_toolsets ?? undefined,
            reasoningEffort: job.reasoning_effort ?? undefined,
          });
          return { text: out.text, ok: out.outcome === "success" };
        },
      });
      const job = scheduler.findJob(target);
      if (!job) fail(`No cron job "${target}"`);
      const res = await scheduler.runJob(job);
      console.log(res.text || (res.noChange ? "(no change)" : res.skipped ? "(skipped by wake gate)" : "(empty)"));
    });
    return;
  }
  fail(`Unknown cron command "${sub}"`);
}

async function docsCommand(argv: string[]): Promise<void> {
  const [sub = "status", ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      profile: { type: "string" },
      bootstrap: { type: "boolean" },
      account: { type: "string" },
      "drive-only": { type: "boolean" },
      "erp-only": { type: "boolean" },
    },
  });
  const root = getRootHome();
  const profile = validateProfileName(values.profile ?? "default");
  const home = getProfileHome(profile, root);
  const env: Record<string, string | undefined> = { ...loadProfileEnv(home), ...process.env };
  const cfg = (await withRuntime(profile, (runtime) => runtime.config.get(profile))).docs;

  if (sub === "status") {
    const storeRoot = resolveDocStoreRoot(home, env);
    const listed = listCachedDocs(home, env);
    const health = loadSyncHealth(storeRoot);
    console.log(`store       ${storeRoot}`);
    console.log(`initialized ${listed.initialized ? "yes" : "no"}`);
    console.log(`docs        ${listed.docs.length}`);
    console.log(`synced_at   ${listed.synced_at ?? health.last_success_at ?? "never"}`);
    console.log(`healthy     ${listed.healthy ? "yes" : `no (${health.consecutive_failures} failure(s): ${health.last_error})`}`);
    return;
  }

  if (sub === "sync") {
    const res = await runDocSyncCycle({
      profileHome: home,
      env,
      bootstrap: values.bootstrap ?? false,
      account: values.account,
      driveOnly: values["drive-only"] ?? false,
      erpOnly: values["erp-only"] ?? false,
      erpServerName: cfg?.erp_server,
      erpApiUrl: cfg?.erp_api_url,
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.errors.length > 0) process.exitCode = 1;
    return;
  }

  fail(`Unknown docs command "${sub}". Use "docs sync" or "docs status".`);
}

const SUBCOMMANDS = { migrate: migrateCommand, cron: cronCommand, docs: docsCommand, sessions: sessionsCommand, secret: secretCommand, desktop: desktopCommand, slack: slackCommand, access: accessCommand, config: configCommand };

/** Runs a command; `serve` keeps running and returns null. */
export async function main(argv: string[]): Promise<number | null> {
  const [cmd = "--help", ...rest] = argv;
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
        runRouter(rest);
        return null;
      case "serve":
        if (process.env.NAKO_GATEWAY_LAUNCHER === "1") {
          console.log(await handoffCommand(getRootHome(), resolve(import.meta.dir, ".."), true));
          return 0;
        }
        await startService(rest);
        return null;
      case "handoff":
        console.log(await handoffCommand(getRootHome(), resolve(import.meta.dir, ".."), true));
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
