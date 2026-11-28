/** One release's agent gateway. The supervisor owns network ingress and the cron clock. */
import process from "node:process";
import { join } from "node:path";
import { createAgentFacade } from "../agent/facade.ts";
import { RestartInterrupt, SteeringQueue } from "../agent/loop.ts";
import { readBuildInfo } from "../build-info.ts";
import { getRootHome, loadProfileConfig } from "../config/index.ts";
import { openDatabase } from "../db/database.ts";
import { NakoRuntime, saveTurnTrace, type TurnOutput, type TurnRequest } from "../runtime.ts";
import { runTraced, span, TurnTrace } from "../trace.ts";
import { Peer } from "../transports/portal-peer.ts";

export type WireTurn = Omit<TurnRequest, "history" | "signal" | "steering" | "shouldPause">;

async function serve() {
  if (!process.send) throw new Error("A gateway worker needs a supervisor");
  const root = getRootHome();
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(loadProfileConfig(root).database?.url ?? join(root, "state.db")) });
  const turns = new Map<string, { controller: AbortController; steering: SteeringQueue }>();
  let pausing = false;
  const peer = new Peer(frame => process.send?.(frame), {
    hello: () => ({ protocol: 1, ...readBuildInfo() }),
    run: async (request: WireTurn) => {
      const id = request.session.id;
      const controller = new AbortController();
      const steering = new SteeringQueue();
      turns.set(id, { controller, steering });
      const trace = new TurnTrace();
      let output: TurnOutput | undefined;
      try {
        output = await runTraced(trace, async () => runtime.facade.runTurn({ ...request,
          history: await span("load session", () => runtime.store.getMessages(id, { activeOnly: true })), signal: controller.signal, steering,
          shouldPause: () => pausing && request.session.source !== "cron" }, {
          text: text => notify("text", id, text),
          tool: event => notify("tool", id, event),
          steer: event => notify("steer", id, event),
          ask: async (question, signal = controller.signal) => {
            signal.throwIfAborted();
            const askId = crypto.randomUUID();
            const cancel = () => notify("cancelAsk", askId);
            signal.addEventListener("abort", cancel, { once: true });
            try { return await peer.call("ask", id, askId, question); }
            finally { signal.removeEventListener("abort", cancel); }
          },
        }));
        return output;
      } finally {
        turns.delete(id);
        await saveTurnTrace(runtime.store, trace, { sessionId: id, profile: request.profile, source: request.session.source }, output);
      }
    },
    steer: (id: string, text: string, images: string | null, steerId?: string, timestamp?: number) =>
      turns.get(id)?.steering.push(text, images, steerId, timestamp),
    abort: (id: string, restart: boolean) => turns.get(id)?.controller.abort(restart ? new RestartInterrupt() : undefined),
    pause: () => { pausing = true; },
    admin: (name: string, args: unknown[]) => {
      const method = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(runtime.facade), name)?.value;
      if (typeof method !== "function" || ["constructor", "runTurn", "shutdown"].includes(name)) throw new Error("Unknown gateway operation");
      return method.apply(runtime.facade, args);
    },
    signedIn: (home: string) => runtime.facade.signIns?.changed(home),
    close: async () => { await runtime.close(); setImmediate(() => process.exit(0)); },
  }, null);
  function notify(method: string, ...args: unknown[]) {
    void peer.call(method, ...args).catch(error => console.error("gateway event delivery failed", method, error));
  }
  runtime.facade = createAgentFacade(runtime, {
    connectMcp: process.env.NAKO_GATEWAY_MCP !== "0",
    portalDir: process.env.NAKO_GATEWAY_PORTAL_DIR,
    onSendMessage: args => peer.call("sendMessage", args) as Promise<Record<string, unknown>>,
    runCronJob: (job, ctx) => peer.call("runCron", job, ctx.profileName),
  });
  runtime.on(event => notify("event", event));
  process.on("message", frame => { if (typeof frame === "string") peer.receive(frame); });
  process.on("disconnect", () => { peer.close(); process.exit(1); });
  // Install the receiver before announcing readiness; IPC frames before this point can be lost.
  process.send("ready");
}
if (import.meta.main) await serve();
