/** Stable Portal and HTTP ingress for a chain of rolling releases. Workers keep a private
 * Portal peer until they finish. No Portal request is replayed onto another worker. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { BACKEND_ASYNC, BACKEND_SYNC, BunWebSocket, HUB_CALLS, portalTarget } from "../transports/portal-link.ts";
import { LinkConnectionError, Peer } from "../transports/portal-peer.ts";
import { readBuildInfo } from "../build-info.ts";
import { lockSupervisor } from "./control.ts";

type Worker = { peer: Peer; api: URL | null };

export function startRouter(root: string, portalDir: string, listenPort: number, entry: string, argv: string[]) {
  const unlock = lockSupervisor(join(root, "router"));
  const token = randomUUID();
  let serving: Worker | null = null, candidate: Worker | null = null;
  let gate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const admissions = new Set<Promise<unknown>>();
  let upstream: Peer | null = null;
  let state = readBuildInfo();
  const resume = () => { candidate = null; gate?.resolve(); gate = null; };
  const requireHub = () => {
    if (!upstream) throw new LinkConnectionError("Portal isn't connected");
    return upstream;
  };
  const backend = async (method: string, args: unknown[]): Promise<unknown> => {
    // A turn accepted on the old process must be in its snapshot before the new one takes over.
    // Never wait for gateway_handoff itself here: it returns only after promotion.
    if (gate && (method === "inbound" || method === "resolve")) {
      await gate.promise;
      return backend(method, args);
    }
    if (!serving) throw new LinkConnectionError("No release is ready");
    const result = serving.peer.call(method, ...args);
    if (method !== "inbound" && method !== "resolve") return result;
    admissions.add(result);
    try { return await result; } finally { admissions.delete(result); }
  };
  function dial() {
    const target = portalTarget(portalDir, root, state);
    if (!target) throw new Error("Router needs a configured Portal");
    const ws = new BunWebSocket(target.url, { headers: { Authorization: `Bearer ${target.token}` } });
    ws.addEventListener("open", () => {
      upstream = new Peer(frame => ws.send(frame), Object.fromEntries([...BACKEND_SYNC, ...BACKEND_ASYNC]
        .map(name => [name, (...args: unknown[]) => backend(name, args)])));
      if (serving) void upstream.call("release_queued", state).catch(() => {});
    });
    ws.addEventListener("message", event => upstream?.receive(String(event.data)));
    ws.addEventListener("close", () => { upstream?.close(); upstream = null; setTimeout(dial, 1000); });
  }
  const workers = Bun.serve<{ slot?: Worker }>({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 403 });
      if (!server.upgrade(req, { data: {} })) return new Response(null, { status: 400 });
    }, websocket: {
      maxPayloadLength: 80 * 1024 * 1024, idleTimeout: 0,
      open(ws: ServerWebSocket<{ slot?: Worker }>) {
        const slot: Worker = { api: null, peer: new Peer(frame => ws.send(frame), {
          ...Object.fromEntries(HUB_CALLS.map(method => [method, (...args: unknown[]) => {
            if (method === "release_queued" && serving !== slot) return null;
            return requireHub().call(method, ...args);
          }])),
          router_prepare: async (port: number) => {
            if (!Number.isInteger(port) || port <= 0 || port > 65535 || candidate) throw new Error("Invalid candidate");
            const api = new URL(`http://127.0.0.1:${port}`);
            const check = await fetch(new URL("/api/health", api), { signal: AbortSignal.timeout(3000) });
            if (!check.ok || !(await check.json()).ok) throw new Error("Candidate API isn't ready");
            await slot.peer.call("restart_work");
            if (candidate || ws.readyState !== WebSocket.OPEN) throw new Error("Candidate is no longer available");
            slot.api = api; candidate = slot; gate = Promise.withResolvers<void>();
            await Promise.allSettled(admissions);
          },
          router_commit: (build: typeof state) => {
            if (candidate !== slot || !slot.api) throw new Error("No prepared candidate");
            serving = slot; state = build; resume();
            void upstream?.call("release_queued", state).catch(() => {});
          },
        }) };
        ws.data.slot = slot;
      },
      message(ws, data) { ws.data.slot?.peer.receive(String(data)); },
      close(ws) {
        const slot = ws.data.slot;
        slot?.peer.close();
        if (slot === candidate) resume();
        if (slot === serving) serving = null;
      },
    } });
  const api = Bun.serve({ hostname: "127.0.0.1", port: listenPort, fetch(req) {
    if (!serving?.api) return new Response("No release is ready", { status: 503 });
    const to = new URL(serving.api); const path = new URL(req.url);
    to.pathname = path.pathname; to.search = path.search;
    return fetch(new Request(to, req), { redirect: "manual" });
  } });
  dial();
  const env: NodeJS.ProcessEnv = { ...process.env, NAKO_ROUTER_URL: workers.url.origin, NAKO_ROUTER_KEY: token };
  delete env.NOTIFY_SOCKET; delete env.INVOCATION_ID;
  const worker = spawn(process.execPath, [entry, "serve", ...argv], { env, stdio: "inherit" });
  worker.on("exit", code => { if (!serving && !candidate) { unlock(); process.exit(code ?? 1); } });
  console.log(`router: ${api.url.origin}`);
}
