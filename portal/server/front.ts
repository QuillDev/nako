import WebSocket from "ws";
import type { RawData } from "ws";
import type { IncomingMessage } from "node:http";
import type { Server, ServerWebSocket } from "bun";
import type { Agent, AgentLink } from "./agent-link.ts";
import { handshakeRefusal } from "./hub/link.ts";
import { DropConnection, SocketUpgrade, keepClose, routePath, type NativeSocket } from "./reply.ts";

export type Listener = "public" | "local";
export type Route = { listener: Listener; method: string; path: string; pattern: string; mode: "forwarded" | "native" };
export type Native = (request: Request) => Response | Promise<Response>;
type Relay = { native?: undefined; upstream: WebSocket; held: { data: RawData; binary: boolean }[]; client?: ServerWebSocket<Relay>; query: URLSearchParams; gateway: boolean; agent?: Agent };

// Per-hop headers: each side of the front speaks its own connection.
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"]);
// Set by each side of a socket handshake on its own.
const HANDSHAKE = /^sec-websocket-(key|version|extensions|accept)$/;
// Above every Python limit (60 MiB bodies, 80 MiB link frames), so Python's own limits decide.
const MAX_BODY = 256 * 1024 * 1024;
const MAX_FRAME = 128 * 1024 * 1024;

/** The route a request lands on in Python: the first one, in Python's order, matching method and path. */
export function routeFor(routes: Route[], listener: Listener, method: string, path: string) {
  return routes.find((route) => route.listener === listener && route.method === method && new RegExp(`^${route.pattern}$`).test(path));
}

function passed(headers: Headers, skip: (name: string) => boolean) {
  const out = new Headers();
  headers.forEach((value, name) => {
    if (!HOP.has(name) && !skip(name)) out.append(name, value);
  });
  return out;
}

function responseHeaders(raw: IncomingMessage["headers"], skip: (name: string) => boolean) {
  const out = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || HOP.has(name) || skip(name)) continue;
    for (const one of Array.isArray(value) ? value : [value]) out.append(name, one);
  }
  return out;
}

async function forward(request: Request, upstream: string, handshake = false) {
  const url = new URL(request.url);
  const headers = passed(request.headers, () => false);
  // A refused socket handshake keeps its Upgrade and Connection, so Python names the same fault.
  if (handshake) for (const name of ["upgrade", "connection"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // fetch would otherwise ask Python for gzip the client never offered.
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "");
  try {
    const answer = await fetch(upstream + url.pathname + url.search, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
      decompress: false,
      timeout: false,
    });
    // Bun sends a streamed body chunked. A body Python sized is read whole, so its Content-Length goes out as Python sent it.
    const body = answer.headers.has("content-length") && request.method !== "HEAD" ? await answer.arrayBuffer() : answer.body;
    const reply = passed(answer.headers, () => false);
    // Python closes the connection after a crash; the front closes its own too.
    if (/(^|,)\s*close\s*(,|$)/i.test(answer.headers.get("connection") ?? "")) reply.set("Connection", "close");
    return new Response(body, { status: answer.status, statusText: answer.statusText, headers: reply });
  } catch {
    return Response.json({ error: "The portal server isn't answering" }, { status: 502 });
  }
}

const closeCode = (code: number) => (code === 1000 || (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999) ? code : undefined);

/** Opens the same socket on Python; resolves to its handshake headers, or to Python's refusal as a response. */
function dial(request: Request, upstream: string, relay: Partial<Relay>) {
  const url = new URL(request.url);
  const protocols = request.headers.get("sec-websocket-protocol")?.split(",").map((p) => p.trim()) ?? [];
  const headers = Object.fromEntries(passed(request.headers, (name) => HANDSHAKE.test(name) || name === "sec-websocket-protocol"));
  return new Promise<Headers | Response>((resolve) => {
    const ws = new WebSocket(upstream.replace(/^http/, "ws") + url.pathname + url.search, protocols, { headers, perMessageDeflate: false, maxPayload: 0, followRedirects: false });
    const held: Relay["held"] = [];
    Object.assign(relay, { upstream: ws, held });
    let handshake = new Headers();
    ws.on("upgrade", (res) => {
      handshake = responseHeaders(res.headers, (name) => HANDSHAKE.test(name) || name === "date" || name === "content-length");
    });
    ws.on("message", (data, binary) => {
      if (relay.client) relay.client.send(binary ? (data as Buffer) : data.toString());
      else held.push({ data, binary });
    });
    ws.on("open", () => resolve(handshake));
    ws.on("close", (code, reason) => relay.client?.close(closeCode(code), reason.toString()));
    ws.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, statusText: res.statusMessage, headers: responseHeaders(res.headers, () => false) }));
        ws.terminate();
      });
    });
    ws.on("error", () => resolve(Response.json({ error: "The portal server isn't answering" }, { status: 502 })));
  });
}

/**
 * One listener in front of one Python listener: native routes answer here, everything else goes through.
 * With `link`, the agent sockets relayed on `/gateway` also carry the calls native routes make.
 */
/** A socket a native route answers itself (routes/ws.ts). */
type Owned = { native: NativeSocket };

/** With no `upstream` (`"front": "alone"`), nothing is passed through: `native` answers every request, the unlisted ones as aiohttp would. */
export function front(listener: Listener, port: number, upstream: string | null, routes: Route[], native?: Native, link?: AgentLink) {
  async function answer(request: Request, server: Server<Relay | Owned>): Promise<Response | undefined> {
    // aiohttp matches routes on the decoded path (keeping %2F and %25), not the raw one.
    if (native && (upstream === null || routeFor(routes, listener, request.method, routePath(request))?.mode === "native")) {
      try {
        const answer = await native(request);
        if (!(answer instanceof SocketUpgrade)) return answer;
        if (server.upgrade(request, { data: { native: answer.socket } })) return undefined;
        return new Response("Handshake error", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      } catch (error) {
        if (!(error instanceof DropConnection)) throw error;
        // Closes the connection unanswered, as aiohttp does.
        server.timeout(request, 1);
        return new Promise<Response>(() => {});
      }
    }
    // Only a GET opens a socket; aiohttp answers any other method on a socket route itself (a 405).
    // A handshake aiohttp would refuse (wrong Connection, version or key) goes to Python as plain HTTP, so it answers its own 400.
    if (upstream === null) throw new Error("no upstream and no native app");
    if (request.method !== "GET") return forward(request, upstream);
    if (handshakeRefusal(request)) return forward(request, upstream, true);
    const url = new URL(request.url);
    const relay: Partial<Relay> = { query: url.searchParams, gateway: link !== undefined && url.pathname === "/gateway" };
    const answer = await dial(request, upstream, relay);
    if (answer instanceof Response) return answer;
    if (server.upgrade(request, { headers: answer, data: relay as Relay })) return undefined;
    relay.upstream?.terminate();
    return new Response("Expected a WebSocket upgrade", { status: 400 });
  
  }

  return Bun.serve<Relay | Owned>({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_BODY,
    idleTimeout: 0,
    fetch: async (request, server) => keepClose(request, await answer(request, server)),
    websocket: {
      maxPayloadLength: MAX_FRAME,
      open(ws) {
        if (ws.data.native) return void ws.data.native.open(ws);
        const data = ws.data as Relay;
        data.client = ws as ServerWebSocket<Relay>;
        if (data.gateway && link) data.agent = link.connected(data.query, (frame) => ws.send(frame));
        for (const { data: held, binary } of data.held.splice(0)) ws.send(binary ? (held as Buffer) : held.toString());
        if (data.upstream.readyState === WebSocket.CLOSED) ws.close();
      },
      message(ws, message) {
        if (ws.data.native) return void ws.data.native.message(message);
        const data = ws.data as Relay;
        if (data.agent && link?.received(data.agent, message)) return;
        data.upstream.send(message);
      },
      close(ws, code, reason) {
        if (ws.data.native) return ws.data.native.closed();
        const data = ws.data as Relay;
        if (data.agent) link?.closed(data.agent);
        const upstream = data.upstream;
        const passedCode = closeCode(code);
        if (passedCode === undefined) upstream.terminate();
        else upstream.close(passedCode, reason);
      },
    },
  });
}
