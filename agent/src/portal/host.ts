/** The Portal application host: messaging, transports, modules, scheduling and sync, run by the gateway's newest Nako. */
import { slackSettings } from "../config/index.ts";
import { type CronJob as SchedulerCronJob, CronScheduler, type Deliverer } from "../cron/scheduler.ts";
import { DesktopReaper } from "../desktops/reaper.ts";
import { CommentWatchService, googleBackendFor } from "../docs/comment-watch.ts";
import { DocSyncService } from "../docs/service.ts";
import { hasDocSyncConfigured } from "../docs/sync.ts";
import type { GatewayState } from "../gateway/handover.ts";
import { ModuleHost } from "../modules/host.ts";
import { MODULES } from "../modules/index.ts";
import type { PortalOptions } from "./facade.ts";
import type { ActiveTurnSnapshot, NakoRuntime, TurnSink } from "../runtime.ts";
import { SkillsStore } from "../skills/store.ts";
import type { ProcessExit } from "../tools/terminal.ts";
import { makePortalCaller } from "../tools/groups.ts";
import { DiscordTransport, type DiscordSession } from "../transports/discord.ts";
import { PortalLink } from "../transports/portal-link.ts";
import { SlackTransport } from "../transports/slack.ts";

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

type SendMessage = ReturnType<typeof messageSender>;

/** Tells a chat its background job ended: the notice joins a running turn, or starts one. A chat with nowhere to reply (a cron run) is skipped. */
function tellChat(runtime: NakoRuntime, resumeSink: (platform: string, chatId: string) => TurnSink | undefined, exit: ProcessExit): void {
  const { platform, chatId, text } = exit;
  const sink = platform && chatId ? resumeSink(platform, chatId) : undefined;
  if (!platform || !chatId || !sink) return;
  runtime.handleInbound({ platform, chatId, profile: exit.profile, text, trigger: "process", sender: { type: "process", id: exit.processId } }, sink)
    .catch((error: unknown) => console.error(`terminal: couldn't tell ${chatId} its process ended`, error));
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

function makeDocSyncServices(runtime: NakoRuntime, disabled: boolean, sendMessage: SendMessage): Map<string, DocSyncService> {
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
function makeCommentWatchers(runtime: NakoRuntime, portalDir: string, sendMessage: SendMessage): Map<string, CommentWatchService> {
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

function makeModules(runtime: NakoRuntime, portalDir: string, sendMessage: SendMessage): ModuleHost {
  return new ModuleHost({
    runtime,
    modules: MODULES,
    portal: makePortalCaller(portalDir),
    notify: async (profile, text) => { await sendMessage({ target: "portal:inbox", message: text, profile }); },
  });
}

/** What the host asks of the gateway's handover chain; read lazily, since the chain is built around the host. */
export type HostGateway = {
  retired: () => boolean;
  state: () => GatewayState;
  activePortalTurns: () => Promise<ActiveTurnSnapshot[]>;
  handoffAgain: () => Promise<GatewayState>;
  cronElsewhere: (id: string) => boolean;
  /** Passes a process exit to the newest Nako of the chain. */
  toNewest: (exit: ProcessExit) => Promise<unknown>;
};

export type PortalHostOptions = {
  values: { "no-portal"?: boolean; "no-cron"?: boolean; "no-doc-sync"?: boolean; "no-discord"?: boolean; "no-slack"?: boolean };
  env: Record<string, string | undefined>;
  rootHome: string;
  profile: string;
  portalDir: string;
  gateway: HostGateway;
};

/** Builds the Portal application host for one gateway process; nothing connects or ticks until `takeIngress`. */
export function createPortalHost(runtime: NakoRuntime, options: PortalHostOptions) {
  const { values, env, rootHome, profile, portalDir, gateway } = options;
  const profileHome = runtime.profileHome(profile);
  const deliverers: Record<string, ProfileDeliverer> = {};
  const schedulers = new Map<string, CronScheduler>();
  const sendMessage = messageSender(deliverers, () => portal, () => slack);
  const modules = makeModules(runtime, portalDir, sendMessage);
  const docSync = makeDocSyncServices(runtime, Boolean(values["no-doc-sync"]), sendMessage);
  const commentWatchers = makeCommentWatchers(runtime, portalDir, sendMessage);
  const desktopReaper = new DesktopReaper({ profileHome, rootHome, store: runtime.store, config: () => runtime.config.get(profile) });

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
      skip: (id) => gateway.cronElsewhere(id),
    });
  };

  const { portal, discord, slack } = makeTransports(runtime, {
    values, env, profile, portalDir, deliverers, modules,
    gatewayState: gateway.state, activeTurns: gateway.activePortalTurns, handoff: gateway.handoffAgain,
  });

  if (!values["no-cron"]) for (const prof of runtime.profiles()) schedulers.set(prof, makeScheduler(prof));

  const resumeSink = (platform: string, chatId: string, replyThread?: string | null) =>
    platform === "portal" ? portal?.sinkFor(chatId) : platform === "slack" ? slack?.resumeSink(chatId, replyThread) : platform === "discord" ? discord?.resumeSink(chatId) : undefined;

  const startBackground = () => {
    for (const scheduler of schedulers.values()) scheduler.start();
    for (const watcher of commentWatchers.values()) watcher.start();
    modules.start();
    if (schedulers.size) {
      const enabled = [...schedulers.values()].reduce((n, s) => n + s.listJobs().filter((j) => j.enabled !== false).length, 0);
      console.log(`cron: ${enabled} enabled jobs across ${schedulers.size} profile(s)`);
    }
    for (const service of docSync.values()) service.start();
    const configuredDocs = [...docSync.values()].filter((s) => hasDocSyncConfigured(s.profileHome)).length;
    if (configuredDocs > 0) console.log(`docs: background sync enabled for ${configuredDocs} profile(s)`);
    desktopReaper.start();
  };

  const stopBackground = () => {
    for (const scheduler of schedulers.values()) scheduler.stop();
    for (const watcher of commentWatchers.values()) watcher.stop();
    modules.stop();
    for (const service of docSync.values()) service.stop();
    desktopReaper.stop();
  };

  return {
    portal,
    modules,
    resumeSink,
    /** Tells a chat this process runs that its background job ended. */
    tellChat: (exit: ProcessExit) => tellChat(runtime, resumeSink, exit),
    /** The Portal application's side of the agent facade. */
    facadeOptions: (): PortalOptions => ({
      portalDir,
      onSendMessage: sendMessage, moduleTools: (prof, config) => modules.tools(prof, config),
      slackActions: () => slack,
      runCronJob: (job, ctx) => (schedulers.get(ctx.profileName) ?? makeScheduler(ctx.profileName)).runJob(job as unknown as SchedulerCronJob),
      // A retired Nako not running that chat's turn passes the notice to the newest one, so two Nakos never run one chat.
      onProcessExit: (exit) => {
        if (!gateway.retired() || runtime.turns().some((turn) => turn.session === exit.sessionId)) return tellChat(runtime, resumeSink, exit);
        gateway.toNewest(exit).catch((error: unknown) => console.error(`terminal: couldn't pass ${exit.processId}'s exit to the newest Nako`, error));
      },
    }),
    status: {
      portal: () => portal?.connected ?? false,
      discord: () => discord !== null,
      slack: () => slack !== null,
      cronJobs: () => [...schedulers.values()].reduce((sum, s) => sum + s.listJobs().length, 0),
    },
    cronRunning: () => [...schedulers.values()].flatMap((s) => s.running()),
    /** Starts the clocks and connects Slack and Discord; the gateway owns the Portal link's dialing. */
    takeIngress: (session: DiscordSession | null) => {
      startBackground();
      if (slack) {
        slack.start().catch((error: unknown) => console.error("slack: couldn't start", error));
        console.log("slack: connecting");
      }
      if (discord) {
        discord.resume(session);
        console.log(session ? "discord: resuming the session" : "discord: connecting");
      }
    },
    /** Stops the clocks and drops Slack and Discord, keeping the Discord session for the newer Nako. */
    dropIngress: (): DiscordSession | null => {
      stopBackground();
      slack?.stop();
      return discord?.suspend() ?? null;
    },
    stopBackground,
    async close() {
      await portal?.stop();
      slack?.stop();
      discord?.stop();
    },
  };
}

export type PortalHost = ReturnType<typeof createPortalHost>;
