import { realpathSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { RestartInterrupt } from "../agent/loop.ts";
import type { BuildInfo } from "../build-info.ts";
import type { SessionRow } from "../db/schemas.ts";
import { ProviderSignIns } from "../providers/signin.ts";
import type { AgentRuntimeFacade, AskRequest, GatewayLease, RuntimeEvent, SteerEvent, ToolEvent, TurnCallbacks, TurnOutput } from "../runtime.ts";
import { Peer } from "../transports/portal-peer.ts";
import type { SendMessageFn } from "../tools/messaging.ts";
import type { CronJob } from "../cron/scheduler.ts";

type Thread = { id: string; title: string; platform: string; profile: string; tools: string[] };
export type GatewayState = BuildInfo & { instance: string; retiring: { instance: string; version: string; threads: Thread[] }[] };
export type GatewayOptions = {
  portalDir: string; connectMcp: boolean; root: string;
  sendMessage: SendMessageFn;
  runCron: (job: CronJob, profile: string) => Promise<unknown>;
  event: (event: RuntimeEvent) => void;
  changed: (state: GatewayState) => void;
  selected?: (directory: string) => Promise<void>;
};
type Slot = {
  instance: string; directory: string; build: BuildInfo; peer: Peer;
  threads: Map<string, Thread>; calls: number; close: () => Promise<void>;
};
const helloSchema = z.object({ protocol: z.literal(1), version: z.string(), build: z.string() });

export class GatewayPool {
  #green?: Slot;
  #retiring = new Set<Slot>();
  #closing = new Set<Promise<void>>();
  #starting: Promise<unknown> = Promise.resolve();
  #closed = false;
  #pausing = false;
  readonly #options: GatewayOptions;
  readonly #callbacks = new Map<string, TurnCallbacks>();
  readonly #asks = new Map<string, { turn: string; controller: AbortController }>();
  readonly signIns: ProviderSignIns;

  constructor(options: GatewayOptions) {
    this.#options = options;
    this.signIns = new ProviderSignIns(home => {
      for (const slot of this.#slots()) void slot.peer.call("signedIn", home).catch(console.error);
    });
  }

  get directory() { return this.#active().directory; }

  #active() {
    if (!this.#green) throw new Error("The agent gateway is starting");
    return this.#green;
  }

  #slots() { return this.#green ? [this.#green, ...this.#retiring] : [...this.#retiring]; }

  state(): GatewayState {
    const green = this.#active();
    return { ...green.build, instance: green.instance, retiring: [...this.#retiring].map(slot => ({
      instance: slot.instance, version: slot.build.version, threads: [...slot.threads.values()],
    })) };
  }

  #changed() { if (this.#green) this.#options.changed(this.state()); }

  handoff(directory: string): Promise<GatewayState> {
    return this.#promote(directory);
  }

  #promote(directory: string, replaceDead?: Slot): Promise<GatewayState> {
    // Serialize readiness and promotion, never the drains. An older slow startup cannot win last.
    const start = this.#starting.then(async () => {
      if (this.#closed || this.#pausing) throw new Error("The supervisor is stopping");
      if (replaceDead && this.#green !== replaceDead) return this.state();
      const candidate = await this.#launch(realpathSync(directory));
      try { await this.#options.selected?.(candidate.directory); }
      catch (error) { await candidate.close(); throw error; }
      if (this.#closed || this.#pausing) { await candidate.close(); throw new Error("The supervisor is stopping"); }
      const previous = this.#green;
      this.#green = candidate;
      if (previous) {
        this.#retiring.add(previous);
        this.#retireIfIdle(previous);
      }
      this.#changed();
      return this.state();
    });
    this.#starting = start.catch(() => undefined);
    return start;
  }

  async #launch(directory: string): Promise<Slot> {
    const child = spawn(process.execPath, [join(directory, "src/gateway/worker.ts")], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: { ...process.env, NAKO_BUN_HOME: this.#options.root, NAKO_GATEWAY_PORTAL_DIR: this.#options.portalDir,
        NAKO_GATEWAY_MCP: this.#options.connectMcp ? "1" : "0" },
    });
    const ready = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<void>();
    let slot: Slot | undefined;
    const peer = new Peer(frame => {
      if (!child.connected) throw new Error("Gateway disconnected");
      child.send(frame);
    }, {
      event: this.#options.event,
      sendMessage: this.#options.sendMessage,
      runCron: this.#options.runCron,
      text: (id: string, text: string) => this.#callbacks.get(id)?.text(text),
      tool: (id: string, event: ToolEvent) => {
        this.#callbacks.get(id)?.tool(event);
        const thread = slot?.threads.get(id);
        if (thread) {
          thread.tools = event.state === "running" ? [...thread.tools, event.name] : removeOne(thread.tools, event.name);
          if (slot && this.#retiring.has(slot)) this.#changed();
        }
      },
      steer: (id: string, event: SteerEvent) => this.#callbacks.get(id)?.steer?.(event),
      ask: async (id: string, askId: string, request: AskRequest) => {
        const callbacks = this.#callbacks.get(id);
        if (!callbacks) throw new Error("Turn ended");
        const controller = new AbortController();
        this.#asks.set(askId, { turn: id, controller });
        try { return await callbacks.ask(request, controller.signal); }
        finally { this.#asks.delete(askId); }
      },
      cancelAsk: (id: string) => this.#asks.get(id)?.controller.abort(),
    }, null);
    child.on("message", frame => {
      if (frame === "ready") ready.resolve();
      else if (typeof frame === "string") peer.receive(frame);
    });
    const disconnected = () => {
      ready.reject(new Error("Gateway exited before readiness"));
      peer.close();
    };
    child.once("error", error => { ready.reject(error); peer.close(); });
    child.once("disconnect", disconnected);
    child.once("close", () => {
      disconnected(); exit.resolve();
      if (slot && this.#green === slot && !this.#closed && !this.#pausing) {
        void this.#promote(directory, slot).catch(error => console.error("gateway recovery failed", error));
      }
    });
    const timer = setTimeout(() => { ready.reject(new Error("Gateway readiness timed out")); child.kill("SIGKILL"); }, 30_000);
    try {
      await ready.promise;
      const build = helloSchema.parse(await peer.call("hello"));
      slot = { directory, build: { version: build.version, build: build.build }, instance: String(child.pid), peer,
        calls: 0, threads: new Map(), close: async () => {
          const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
          try { await peer.call("close").catch(() => undefined); await exit.promise; }
          finally { clearTimeout(deadline); }
        },
      };
      return slot;
    } catch (error) { child.kill("SIGKILL"); throw error; }
    finally { clearTimeout(timer); }
  }

  #retireIfIdle(slot: Slot) {
    if (!this.#retiring.has(slot) || slot.threads.size || slot.calls) return;
    this.#retiring.delete(slot);
    const closing = slot.close().catch(console.error);
    this.#closing.add(closing);
    void closing.finally(() => this.#closing.delete(closing));
  }

  acquire(session: SessionRow): GatewayLease {
    const slot = this.#active();
    const id = session.id;
    slot.threads.set(id, { id, title: session.title || session.chat_id || id, platform: session.source,
      profile: session.profile_name ?? "default", tools: [] });
    return {
      runTurn: async (request, callbacks) => {
        const { history: _history, signal, steering, shouldPause: _pause, ...wire } = request;
        this.#callbacks.set(id, callbacks);
        const result = slot.peer.call("run", wire);
        const abort = () => void slot.peer.call("abort", id, signal.reason instanceof RestartInterrupt).catch(console.error);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        steering?.forward((text, images, steerId, timestamp) => void slot.peer.call("steer", id, text, images, steerId, timestamp).catch(console.error));
        try { return await result as TurnOutput; }
        finally { signal.removeEventListener("abort", abort); this.#callbacks.delete(id); }
      },
      release: () => {
        for (const ask of this.#asks.values()) if (ask.turn === id) ask.controller.abort();
        slot.threads.delete(id);
        if (this.#retiring.has(slot)) { this.#retireIfIdle(slot); this.#changed(); }
      },
    };
  }

  // Operator settings go to green. Process inspection follows the session to the gateway running its tools.
  facade(): AgentRuntimeFacade {
    const admin = <K extends Exclude<keyof AgentRuntimeFacade, "signIns" | "runTurn" | "shutdown">>(method: K) => (async (...args: unknown[]) => {
      let slot = this.#active();
      if (method === "processes" || method === "processLog") {
        slot = this.#slots().find(candidate => candidate.threads.has(String(args[1]))) ?? slot;
      }
      slot.calls++;
      try { return await slot.peer.call("admin", method, args); }
      finally {
        slot.calls--;
        if (this.#retiring.has(slot)) { this.#retireIfIdle(slot); this.#changed(); }
      }
    }) as NonNullable<AgentRuntimeFacade[K]>;
    return {
      providers: admin("providers"),
      usage: admin("usage"),
      useReset: admin("useReset"),
      setProviderKey: admin("setProviderKey"),
      removeProviderKey: admin("removeProviderKey"),
      models: admin("models"),
      model: admin("model"),
      modelOptions: admin("modelOptions"),
      setModelOptions: admin("setModelOptions"),
      sessionModel: admin("sessionModel"),
      setSessionModel: admin("setSessionModel"),
      mcpServers: admin("mcpServers"),
      mcpAdd: admin("mcpAdd"),
      mcpSetEnabled: admin("mcpSetEnabled"),
      mcpRemove: admin("mcpRemove"),
      mcpTest: admin("mcpTest"),
      mcpSetTools: admin("mcpSetTools"),
      commands: admin("commands"),
      processes: admin("processes"),
      processLog: admin("processLog"),
      signIns: this.signIns,
      runTurn: () => { throw new Error("Turn has no gateway owner"); },
    };
  }

  pause() {
    this.#pausing = true;
    for (const slot of this.#slots()) void slot.peer.call("pause").catch(console.error);
  }

  async close() {
    this.#closed = true;
    this.signIns.shutdown();
    await this.#starting;
    await Promise.all([...this.#closing, ...this.#slots().map(slot => slot.close())]);
  }
}

function removeOne(items: string[], value: string): string[] {
  const index = items.indexOf(value);
  return index < 0 ? items : items.toSpliced(index, 1);
}
