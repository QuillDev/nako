/** The Portal application host: messaging, transports, modules and scheduling, run by the gateway's newest Nako. */
import { type CronJob as SchedulerCronJob, CronScheduler, type Deliverer } from "./cron/scheduler.ts";
import { DesktopReaper } from "./desktops/reaper.ts";
import type { GatewayState } from "./handover.ts";
import { type HandedOver, ModuleHost } from "./modules/host.ts";
import { MODULES } from "./modules/index.ts";
import type { PortalOptions } from "./facade.ts";
import type { ActiveTurnSnapshot, NakoRuntime, TurnSink } from "./runtime.ts";
import { SkillsStore } from "../../../agent/src/skills/store.ts";
import type { ProcessExit } from "../../../agent/src/tools/terminal.ts";
import { makePortalCaller } from "./tools/groups.ts";
import { PortalLink } from "./transports/portal-link.ts";

/** A deliverer that also knows which profile is sending; the portal opens `inbox` and `new` in it. */
type ProfileDeliverer = (...args: [...Parameters<Deliverer>, profile?: string]) => Promise<void>;

/** Sends a message to a platform's chat, as the send_message tool asks. */
function messageSender(deliverers: () => Record<string, ProfileDeliverer>, portalLink: () => PortalLink | null, modules: () => ModuleHost) {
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
    const deliver = deliverers()[platform];
    if (!deliver) throw new Error(`${platform} isn't connected`);
    const threadColon = platform === "slack" && rest ? rest.indexOf(":") : -1;
    const chatId = threadColon > 0 && rest ? rest.slice(0, threadColon) : rest;
    const threadId = threadColon > 0 && rest ? rest.slice(threadColon + 1) : null;
    if (platform === "slack") {
      // Straight to the connector, so the caller gets the ts values it needs to edit the message later.
      const ts = await modules().deliver(platform, args.profile, { chatId, threadId }, args.message, args.blocks);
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
function tellChat(runtime: NakoRuntime, resumeSink: (platform: string, chatId: string, replyThread?: string | null, profile?: string) => TurnSink | undefined, exit: ProcessExit): void {
  const { platform, chatId, text } = exit;
  const sink = platform && chatId ? resumeSink(platform, chatId, undefined, exit.profile) : undefined;
  if (!platform || !chatId || !sink) return;
  runtime.handleInbound({ platform, chatId, profile: exit.profile, text, trigger: "process", sender: { type: "process", id: exit.processId } }, sink)
    .catch((error: unknown) => console.error(`terminal: couldn't tell ${chatId} its process ended`, error));
}

type TransportOptions = {
  values: { "no-portal"?: boolean };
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
  const { values, env, portalDir, deliverers } = options;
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

  return { portal };
}

function makeModules(runtime: NakoRuntime, noDocSync: boolean, portalDir: string, sendMessage: SendMessage, off: string[]): ModuleHost {
  return new ModuleHost({
    runtime,
    modules: noDocSync ? MODULES.filter((module) => module.name !== "drive_sync" && module.name !== "erp_sync") : MODULES,
    off,
    portal: makePortalCaller(portalDir),
    notify: async (profile, text) => { await sendMessage({ target: "portal:inbox", message: text, profile }); },
    post: async (profile, target, message) => { await sendMessage({ target, message, profile }); },
    judge: async (profile, { session, instructions, text }) => (await runtime.facade.judgeComment?.(profile, { sessionId: session, instructions, text })) ?? null,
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
  // Platforms a module connects are reached through it, whenever it is connected.
  const liveDeliverers = (): Record<string, ProfileDeliverer> => ({ ...deliverers, ...Object.fromEntries(modules.platforms().map((name): [string, ProfileDeliverer] =>
    [name, async (to, text, _job, prof) => { await modules.deliver(name, prof, to, text); }])) });
  const sendMessage = messageSender(liveDeliverers, () => portal, () => modules);
  const modules = makeModules(runtime, Boolean(values["no-doc-sync"]), portalDir, sendMessage, [...(values["no-discord"] ? ["discord"] : []), ...(values["no-slack"] ? ["slack"] : [])]);
  const desktopReaper = new DesktopReaper({ profileHome, rootHome, store: runtime.store, config: () => runtime.config.get(profile) });

  const makeScheduler = (prof: string): CronScheduler => {
    const home = runtime.profileHome(prof);
    const skills = new SkillsStore(home);
    return new CronScheduler({
      profileHome: home,
      // A job's output goes out as its own profile, whichever one Portal shows.
      deliverers: () => Object.fromEntries(Object.entries(liveDeliverers()).map(([name, deliver]): [string, Deliverer] => [name, (to, text, job) => deliver(to, text, job, prof)])),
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

  const { portal } = makeTransports(runtime, {
    values, env, profile, portalDir, deliverers, modules,
    gatewayState: gateway.state, activeTurns: gateway.activePortalTurns, handoff: gateway.handoffAgain,
  });

  if (!values["no-cron"]) for (const prof of runtime.profiles()) schedulers.set(prof, makeScheduler(prof));

  const resumeSink = (platform: string, chatId: string, replyThread?: string | null, prof?: string) =>
    platform === "portal" ? portal?.sinkFor(chatId) : modules.sink(platform, prof, chatId, replyThread);

  const startBackground = (handedOver?: HandedOver) => {
    for (const scheduler of schedulers.values()) scheduler.start();
    modules.start(handedOver);
    if (schedulers.size) {
      const enabled = [...schedulers.values()].reduce((n, s) => n + s.listJobs().filter((j) => j.enabled !== false).length, 0);
      console.log(`cron: ${enabled} enabled jobs across ${schedulers.size} profile(s)`);
    }
    desktopReaper.start();
  };

  const stopBackground = () => {
    for (const scheduler of schedulers.values()) scheduler.stop();
    modules.stop();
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
      onSendMessage: sendMessage, moduleTools: (prof, config) => modules.tools(prof, config), modules: { prompt: (prof, config, chat) => modules.prompt(prof, config, chat), restricted: (prof, config, chat) => modules.restricted(prof, config, chat) },
      slackHistory: (prof, channel, thread, limit) => modules.history("slack", prof, channel, thread, limit),
      runCronJob: (job, ctx) => (schedulers.get(ctx.profileName) ?? makeScheduler(ctx.profileName)).runJob(job as unknown as SchedulerCronJob),
      // A retired Nako not running that chat's turn passes the notice to the newest one, so two Nakos never run one chat.
      onProcessExit: (exit) => {
        if (!gateway.retired() || runtime.turns().some((turn) => turn.session === exit.sessionId)) return tellChat(runtime, resumeSink, exit);
        gateway.toNewest(exit).catch((error: unknown) => console.error(`terminal: couldn't pass ${exit.processId}'s exit to the newest Nako`, error));
      },
    }),
    status: {
      portal: () => portal?.connected ?? false,
      discord: () => modules.platforms().includes("discord"),
      slack: () => modules.platforms().includes("slack"),
      cronJobs: () => [...schedulers.values()].reduce((sum, s) => sum + s.listJobs().length, 0),
    },
    cronRunning: () => [...schedulers.values()].flatMap((s) => s.running()),
    /** Starts the clocks and the modules (with what the last Nako's handed over); the gateway owns the Portal link's dialing. */
    takeIngress: (handedOver: HandedOver) => startBackground(handedOver),
    /** Stops the clocks, and suspends the modules so the newer Nako resumes what they hand over (Discord's session). */
    dropIngress: (): HandedOver => {
      const handedOver = modules.suspend();
      stopBackground();
      return handedOver;
    },
    stopBackground,
    async close() {
      await portal?.stop();
    },
  };
}

export type PortalHost = ReturnType<typeof createPortalHost>;
