/** Text-chat slice. Separate loopback listener for the agent; browsers never see its RPC token. */
import { loginApp } from "./login.ts";
import type { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Peer, LinkConnectionError } from "../../agent/src/transports/portal-peer.ts";
import type { ServerWebSocket } from "bun";

type Viewer = { digest: string; watch: string | null };
type Frame = Record<string, unknown>;
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
const clean = (text: string) => text.replace(/\s*<signoff>[^<]*<\/signoff>\s*/gi, "\n\n").replace(/(?:^|\n)\s*<signoff>[^<\n]*$/i, "").trim();

export function startChat(db: Database, origin: URL, localToken: string, port: number, privatePort: number, androidCert?: string) {
  if (!localToken.trim()) throw new Error("Missing gateway token");
  const login = loginApp(db, origin, androidCert);
  const turns = new Map<string, string>();
  const valid = db.query<{ ok: number }, [string, number]>("SELECT 1 AS ok FROM logins l JOIN credentials c ON c.id=l.credential_id WHERE token_hash=? AND expires_at>=?");
  const authorized = (digest: string) => !!valid.get(digest, Date.now() / 1000);
  let peer: Peer | null = null;
  const live = new Map<string, Map<string, { id: string; text: string; after: number }>>();
  const viewers = new Set<ServerWebSocket<Viewer>>();
  function publish(frame: Frame, session?: string) {
    for (const ws of viewers) {
      if (!authorized(ws.data.digest)) ws.close(1008, "Login revoked");
      else if (!session || ws.data.watch === session) ws.send(JSON.stringify(frame));
    }
  }
  const event = (session: string, type: string, payload: Frame = {}) => publish({ kind: "event", session, type, payload }, session);
  function call(name: string, ...args: unknown[]) {
    if (!peer) throw new LinkConnectionError("Nako is offline right now");
    return peer.call(name, ...args);
  }
  async function sessionOf(chat: string) {
    const sid = await call("session_of", chat);
    // session_of can find another profile; chat_of checks the currently served profile.
    return typeof sid === "string" && await call("chat_of", sid) === chat ? sid : null;
  }
  const methods = {
    sessions_changed: () => publish({ kind: "sessions.changed" }),
    turn_started: async (chat: string) => {
      const sid = await sessionOf(chat);
      if (sid) { turns.set(chat, sid); live.set(sid, new Map()); event(sid, "message.start"); }
    },
    outgoing: async (chat: string, id: string, raw: string) => {
      const sid = turns.get(chat) ?? await sessionOf(chat);
      if (!sid) return;
      const text = clean(raw);
      live.get(sid)?.set(id, { id, text, after: 0 });
      event(sid, "gateway.message", { id, text });
    },
    turn_finished: async (chat: string, outcome: string) => {
      const sid = await sessionOf(chat);
      const started = turns.get(chat);
      if (started) live.delete(started);
      turns.delete(chat);
      if (sid) { live.delete(sid); event(sid, "message.complete", { status: outcome === "failure" ? "error" : "complete" }); }
    },
  };
  const agent = Bun.serve<{ peer?: Peer }>({ hostname: "127.0.0.1", port: privatePort,
    fetch(req, server) {
      const url = new URL(req.url);
      const header = Buffer.from(req.headers.get("Authorization") ?? ""), expected = Buffer.from(`Bearer ${localToken}`);
      if (url.pathname !== "/gateway" || url.searchParams.get("backend") !== "bun" || header.length !== expected.length || !timingSafeEqual(header, expected)) return reply({ error: "unauthorized" }, 401);
      if (peer) return reply({ error: "already connected" }, 409);
      return server.upgrade(req, { data: {} }) ? undefined : reply({ error: "websocket required" }, 400);
    }, websocket: {
      open(ws) {
        if (peer) { ws.close(1008); return; }
        ws.data.peer = peer = new Peer(text => { ws.send(text); }, methods, 15_000);
        publish({ kind: "hub.connected" });
      },
      message(ws, msg) { if (typeof msg === "string") ws.data.peer?.receive(msg); },
      close(ws) { if (ws.data.peer && peer === ws.data.peer) { peer.close(); peer = null; live.clear(); turns.clear(); publish({ kind: "hub.disconnected" }); } },
    },
  });
  const cookie = origin.protocol === "https:" ? "__Host-portal" : "portal";
  async function routes(req: Request, url: URL) {
    const path = url.pathname;
    const match = /^\/api\/sessions\/([a-zA-Z0-9_-]+)(\/messages)?$/.exec(path);
    if (path !== "/api/sessions" && !match) return reply({ error: "not found" }, 404);
    if (req.method === "GET" && path === "/api/sessions") {
      const rows = await call("sessions") as Frame[];
      return reply(rows.map(r => ({ ...r, chat: r.chat_id, title: r.title || r.preview || "untitled", status: live.has(String(r.id)) ? "working" : null, finished: false, notifications: r.chat_id === "inbox", reviews: r.chat_id === "reviews" })));
    }
    const sid = match?.[1];
    const existing = sid ? await call("chat_of", sid) : null;
    if (sid && typeof existing !== "string") return reply({ error: "No such portal chat" }, 404);
    if (req.method === "GET" && sid && !match?.[2]) {
      const t = await call("thread", sid) as { title: string; source: string; messages: Frame[] } | null;
      if (!t || t.source !== "portal") return reply({ error: "No such portal chat" }, 404);
      const messages = t.messages.map(({ result: _result, ...row }) => row.role === "assistant" ? { ...row, text: clean(String(row.text ?? "")) } : row);
      const count = messages.length;
      const index = (key: string, fallback: number) => Math.min(count, Math.max(0, Number(url.searchParams.get(key) ?? fallback) || 0));
      const end = url.searchParams.has("since") ? count : index("before", count);
      let start = end;
      if (url.searchParams.has("since")) start = index("since", 0);
      else for (let spoken = 0; start && spoken < 30;) if (messages[--start]?.role !== "tool") spoken++;
      const progress = live.get(sid);
      return reply({ session: sid, source: "portal", title: t.title, start, messages: messages.slice(start, end), running: !!progress, status: progress ? "working" : null, requests: [], gateway: true,
        ...(progress ? { live: { messages: [...progress.values()], tools: [] } } : {}) });
    }
    if (req.method !== "POST" || (sid && !match?.[2])) return reply({ error: "method not allowed" }, 405);
    const form = await req.formData().catch(() => null);
    if (!form || [...form.keys()].some(k => k !== "text")) return reply({ error: "Only text is supported on this route" }, 400);
    const text = form.get("text");
    if (typeof text !== "string" || !text.trim()) return reply({ error: "Write something first" }, 400);
    const chat = existing ?? randomUUID().replaceAll("-", "").slice(0, 16);
    const session = sid ?? await call("new_thread", chat);
    await call("inbound", chat, text, []);
    return reply(sid ? { status: "sent" } : { session, status: "sent" });
  }
  const site = Bun.serve<Viewer>({ hostname: "127.0.0.1", port, maxRequestBodySize: 1024 * 1024,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/api/login/options" || url.pathname === "/api/login/finish") return login.fetch(req);
      if ((req.method !== "GET" || url.pathname === "/ws") && req.headers.get("Origin") !== origin.origin) return reply({ error: "bad origin" }, 403);
      const token = req.headers.get("Cookie")?.split(/;\s*/).find(c => c.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
      const digest = createHash("sha256").update(token ?? "").digest("hex");
      if (!token || !authorized(digest)) return reply({ error: "sign in" }, 401);
      if (url.pathname === "/ws") return server.upgrade(req, { data: { digest, watch: null } }) ? undefined : reply({ error: "websocket required" }, 400);
      try { return await routes(req, url); } catch (err) {
        return err instanceof LinkConnectionError ? reply({ error: "Nako is offline right now" }, 503) : reply({ error: "Chat request failed" }, 400);
      }
    }, websocket: {
      open(ws) { viewers.add(ws); ws.send(JSON.stringify({ kind: peer ? "hub.connected" : "hub.disconnected" })); },
      message(ws, raw) {
        if (!authorized(ws.data.digest)) { ws.close(1008); return; }
        if (typeof raw !== "string") return;
        try { const data = JSON.parse(raw); if (typeof data?.watch === "string") ws.data.watch = data.watch || null; } catch { /* Ignore malformed watch frames. */ }
      }, close(ws) { viewers.delete(ws); },
    },
  });
  return { site, agent, async stop() { await Promise.all([site.stop(true), agent.stop(true)]); } };
}
