/** Gateway daemon and router startup: transports, API server, handover, cron, and doc sync. */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createAgentFacade } from "../agent/facade.ts";
import { nextServiceRelease, readBuildInfo } from "../build-info.ts";
import {
  ensureProfileDirs,
  getProfileHome,
  getRootHome,
  loadProfileEnv,
  slackSettings,
  validateProfileName,
} from "../config/index.ts";
import { type CronJob as SchedulerCronJob, CronScheduler, type Deliverer } from "../cron/scheduler.ts";
import { openDatabase } from "../db/database.ts";
import { DesktopReaper } from "../desktops/reaper.ts";
import { CommentWatchService, googleBackendFor } from "../docs/comment-watch.ts";
import { DocSyncService } from "../docs/service.ts";
import { hasDocSyncConfigured } from "../docs/sync.ts";
import { callEndpoint, type Endpoint, lockSupervisor, serveControl } from "../gateway/control.ts";
import { type GatewayState, Handover } from "../gateway/handover.ts";
import { startRouter } from "../gateway/router.ts";
import { type ActiveTurnSnapshot, type AgentRuntimeFacade, NakoRuntime, type TurnSink } from "../runtime.ts";
import { createApi } from "../server/api.ts";
import { ModuleHost } from "../modules/host.ts";
import { MODULES } from "../modules/index.ts";
import { SkillsStore } from "../skills/store.ts";
import type { ProcessExit } from "../tools/terminal.ts";
import { makePortalCaller } from "../tools/groups.ts";
import { DiscordTransport, type DiscordSession } from "../transports/discord.ts";
import { type BackendMethod, type HubCall, PortalLink } from "../transports/portal-link.ts";
import { SlackTransport } from "../transports/slack.ts";
import { databaseTarget, seedAccess } from "./helpers.ts";

function ensureApiToken(root: string): string {
  const path = join(root, "api-token");
  if (!existsSync(path)) writeFileSync(path, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
  return readFileSync(path, "utf8").trim();
}

function forceStop(runtime: NakoRuntime): void {
  console.log("shutdown: stopping running tools now");
  runtime.forceDrain();
}

/** A deliverer that also knows which profile is sending; the portal opens `inbox` and `new` in it. */
type ProfileDeliverer = (...args: [...Parameters<Deliverer>, profile?: string]) => Promise<void>;

/** Sends a message to a platform's chat, as the send_message tool asks. */
function messageSender(deliverers: Record<string, ProfileDeliverer>, portalLink: () => PortalLink | null, slackLink: () => SlackTransport | null) {
  return async (args: { target: string; message: string; blocks?: Array<Record<string, unknown>>; platform?: string; chatId?: string; profile?: string }) => {
    const raw = args.target.trim();
    const resolved = raw === "origin" && args.platform ? `${args.platform}${args.chatId ? `:${args.chatId}` : ""}` : raw;
    const colon = resolved.indexOf(":");
    const platform = colon === -1 ? resolved : resolved.slice(0, colon);
    const rest = colon === -1 ? null : resolved.slice(colon + 1) || null;
    const portal = portalLink();
    if (platform === "portal") {
      if (!portal) throw new Error("Portal isn't connected");
      const chat = await portal.post(rest ?? "inbox", args.message, args.profile);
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
  deliverers: Record<string, ProfileDeliverer>;
  gatewayState: () => GatewayState;
  activeTurns: () => Promise<ActiveTurnSnapshot[]>;
  handoff: () => Promise<GatewayState>;
  modules: ModuleHost;
};

/** Builds the configured transports without connecting them; only the newest Nako connects. */
function makeTransports(runtime: NakoRuntime, options: TransportOptions) {
  const { values, env, profile, portalDir, deliverers } = options;
  let portal: PortalLink | null = null;
  if (!values["no-portal"]) {
    const link = new PortalLink(runtime, { portalDir, localUrl: env.NAKO_ROUTER_URL, token: env.NAKO_ROUTER_KEY, gatewayState: options.gatewayState, activeTurns: options.activeTurns, handoff: options.handoff, modules: options.modules });
    if (link.target()) {
      portal = link;
      deliverers.portal = async (to, text, _job, sender) => {
        await link.post(to.chatId ?? "inbox", text, sender);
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

export function runRouter(rest: string[], entryPath: string) {
  const { port, "portal-dir": portalDir } = serveOptions(rest);
  const root = getRootHome();
  startRouter(root, resolve(portalDir ?? join(root, "nako-portal")), Number(port ?? 8650), entryPath, rest);
}

// The 0.3.12 updater launches the selected release with its existing `serve`
// argv, not the newly installed unit's argv. Keep `serve` compatible on rollback.
export function startService(argv: string[], entryPath: string, agentDir: string) {
  const managed = process.platform === "linux" && process.env.NOTIFY_SOCKET && process.env.INVOCATION_ID;
  if (managed && !process.env.NAKO_ROUTER_URL && !argv.includes("--no-portal")) {
    const dir = serveOptions(argv)["portal-dir"] ?? join(getRootHome(), "nako-portal");
    if (existsSync(join(dir, "local-url")) && existsSync(join(dir, "local-token"))) return runRouter(argv, entryPath);
  }
  return serve(argv, agentDir);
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
            await sendMessage({ target, message, profile: prof });
          } catch {
            console.warn(`docs: ${message}`);
          }
        },
      }),
    );
  }
  return services;
}

/** One Drive comment watcher per profile; each sends new asks to a file's home thread and pings the inbox on Nako's replies. */
function makeCommentWatchers(runtime: NakoRuntime, portalDir: string, sendMessage: ReturnType<typeof messageSender>): Map<string, CommentWatchService> {
  const call = makePortalCaller(portalDir);
  return new Map(runtime.profiles().map((prof) => [prof, new CommentWatchService({
    profile: prof,
    profileHome: runtime.profileHome(prof),
    store: runtime.store,
    backend: () => googleBackendFor(runtime.profileHome(prof)),
    judge: async ({ home, thread, text }) => (await runtime.facade.judgeComment?.(prof, { sessionId: home, thread, text })) ?? null,
    sendToThread: async (session, text) => { await call("POST", `/sessions/${encodeURIComponent(session)}/messages`, { text }); },
    notify: async (text) => { await sendMessage({ target: "portal:inbox", message: text, profile: prof }); },
    intervalSeconds: async () => (await runtime.config.get(prof)).docs?.comment_watch_interval_seconds,
  })]));
}

function makeModules(runtime: NakoRuntime, portalDir: string, sendMessage: ReturnType<typeof messageSender>): ModuleHost {
  return new ModuleHost({
    runtime,
    modules: MODULES,
    portal: makePortalCaller(portalDir),
    notify: async (profile, text) => { await sendMessage({ target: "portal:inbox", message: text, profile }); },
  });
}

type BackgroundServices = { schedulers: Map<string, CronScheduler>; docSync: Map<string, DocSyncService>; commentWatchers: Map<string, CommentWatchService>; modules: ModuleHost };

function startBackgroundServices({ schedulers, docSync: docSyncServices, commentWatchers, modules }: BackgroundServices): void {
  for (const scheduler of schedulers.values()) scheduler.start();
  for (const watcher of commentWatchers.values()) watcher.start();
  modules.start();
  if (schedulers.size) {
    const enabled = [...schedulers.values()].reduce((n, s) => n + s.listJobs().filter((j) => j.enabled !== false).length, 0);
    console.log(`cron: ${enabled} enabled jobs across ${schedulers.size} profile(s)`);
  }
  for (const docSync of docSyncServices.values()) docSync.start();
  const configuredDocs = [...docSyncServices.values()].filter((s) => hasDocSyncConfigured(s.profileHome)).length;
  if (configuredDocs > 0) console.log(`docs: background sync enabled for ${configuredDocs} profile(s)`);
}

function stopBackgroundServices({ schedulers, docSync: docSyncServices, commentWatchers, modules }: BackgroundServices): void {
  for (const scheduler of schedulers.values()) scheduler.stop();
  for (const watcher of commentWatchers.values()) watcher.stop();
  modules.stop();
  for (const docSync of docSyncServices.values()) docSync.stop();
}

async function serve(argv: string[], agentDir: string) {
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
  const deliverers: Record<string, ProfileDeliverer> = {};
  await seedAccess(runtime, profile, env);
  const schedulers = new Map<string, CronScheduler>();
  const directory = agentDir;
  const build = readBuildInfo();

  const sendMessage = messageSender(deliverers, () => portal, () => slack);
  const modules = makeModules(runtime, portalDir, sendMessage);
  const background = { schedulers, docSync: makeDocSyncServices(runtime, Boolean(values["no-doc-sync"]), sendMessage), commentWatchers: makeCommentWatchers(runtime, portalDir, sendMessage), modules };
  const desktopReaper = new DesktopReaper({ profileHome, rootHome: root, store: runtime.store, config: () => runtime.config.get(profile) });

  const makeScheduler = (prof: string): CronScheduler => {
    const home = runtime.profileHome(prof);
    const skills = new SkillsStore(home);
    return new CronScheduler({
      profileHome: home,
      // A job's output goes out as its own profile, whichever one Portal shows.
      deliverers: Object.fromEntries(Object.entries(deliverers).map(([name, deliver]): [string, Deliverer] => [name, (to, text, job) => deliver(to, text, job, prof)])),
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
    onSendMessage: sendMessage, moduleTools: (prof, config) => modules.tools(prof, config),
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
    startBackgroundServices(background);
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
    stopBackgroundServices(background);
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
    values, env, profile, portalDir, deliverers, modules,
    gatewayState: () => handover.state(), activeTurns: () => handover.activePortalTurns(), handoff: () => handover.handoff(directory, true),
  });

  if (!values["no-cron"]) for (const prof of runtime.profiles()) schedulers.set(prof, makeScheduler(prof));

  const apiApp = createApi(runtime, {
    token: ensureApiToken(root), webhook: (name, path, request) => modules.webhook(name, path, request),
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
    stopBackgroundServices(background);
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
