import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../../agent/src/runtime.ts";
import { PortalLink } from "../../agent/src/transports/portal-link.ts";
import { startChat } from "./chat.ts";

test("an authenticated chat streams edits and resumes from the saved reply without a Python hub", async () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE credentials(id BLOB PRIMARY KEY, cose_key BLOB, sign_count INTEGER, last_used_at REAL)");
  db.run("CREATE TABLE logins(token_hash TEXT, credential_id BLOB, expires_at REAL)");
  db.run("INSERT INTO credentials(id) VALUES (x'01')");
  db.run("INSERT INTO logins VALUES (?,x'01',?)", [createHash("sha256").update("sandbox").digest("hex"), Date.now()/1000 + 60]);
  const origin = new URL("https://portal.example.test"), token = "sandbox-link";
  const { site, agent, stop } = startChat(db, origin, token, 0, 0);
  const root = mkdtempSync(join(tmpdir(), "nako-native-chat-"));
  const gate = Promise.withResolvers<void>();
  const rt = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), async runTurn(_request, cb) {
      cb.text("hello"); await gate.promise; return { text: "hello there", outcome: "success" };
    },
  } });
  const link = new PortalLink(rt, { portalDir: root, localUrl: `http://127.0.0.1:${agent.port}`, token });
  const headers = { Origin: origin.origin, Cookie: "__Host-portal=sandbox" };
  const clients: WebSocket[] = [];
  async function watch(sid: string) {
    const WS = WebSocket as unknown as new(url: string, opts: Bun.WebSocketOptions) => WebSocket;
    const ws = new WS(`ws://127.0.0.1:${site.port}/ws`, { headers }); clients.push(ws);
    const frames: Array<{ type?: string; session?: string; payload?: { id?: string; text?: string } }> = [];
    ws.onmessage = e => frames.push(JSON.parse(e.data));
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject; });
    ws.send(JSON.stringify({watch: sid})); return {ws, frames};
  }
  const url = `http://127.0.0.1:${site.port}/api/sessions`;
  try {
    link.start(); await link.waitConnected();
    const session = await rt.ensureChat("portal", "sample", { title: "test" });
    const path = `${url}/${session.id}`;
    expect((await fetch(path)).status).toBe(401);
    const first = await watch(session.id);
    const sent = await fetch(path + "/messages", { method: "POST", headers, body: new URLSearchParams({text:"hi"}) });
    expect(sent.status).toBe(200);
    await until(() => first.frames.some(f => f.payload?.text === "hello"));
    first.ws.close(); const second = await watch(session.id);
    const midway = await (await fetch(path, { headers })).json();
    expect(midway.live.messages.map((m: { text: string }) => m.text)).toEqual(["hello"]);
    gate.resolve(); await until(() => second.frames.some(f => f.type === "message.complete"));
    const final = second.frames.find(f => f.payload?.text === "hello there");
    expect(final?.payload?.id).toBe(midway.live.messages[0].id);
    const saved = await (await fetch(path, {headers})).json();
    expect(saved.running).toBe(false);
    expect(saved.messages.map((m: {text: string}) => m.text)).toEqual(["hi", "hello there"]);
  } finally {
    gate.resolve(); for (const ws of clients) ws.close(); await link.stop(); await stop(); await rt.close(); db.close(); rmSync(root, { recursive: true, force: true });
  }
});

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(5); }
  throw new Error("expected stream frame not received");
}
