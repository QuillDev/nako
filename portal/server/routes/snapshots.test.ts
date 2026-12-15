import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../agent/src/db/database.ts";
import { PlatformLog } from "../../../agent/src/db/platform-log.ts";
import { SessionStore } from "../../../agent/src/db/sessions.ts";
import { ToolRegistry } from "../../../agent/src/tools/registry.ts";
import { createPortal } from "../app.ts";
import { createContextTools } from "../gateway/context.ts";
import { Store } from "../store/store.ts";

test("sharing freezes only the chosen document and current Slack thread until unpublished", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-snapshots-"));
  const path = join(root, "state.db");
  const db = await openDatabase(path);
  const store = new Store(join(root, "portal.db"));
  const cache = join(root, "profiles", "work", "doc-store");
  mkdirSync(cache, { recursive: true });
  const docs = new Database(join(cache, "index.sqlite"));
  const origin = "https://portal.example.test";
  const app = createPortal({ origin, home: root, data: root, webRoot: root }, store);
  try {
    const key = Buffer.from("dev");
    store.invite("editor", "admin");
    store.addCredential(key, key, 0, "dev", "editor");
    const headers = { Origin: origin, Cookie: `__Host-portal=${store.startLogin(key)}` };
    const url = `${origin}/api/snapshots`;
    const list = async (q = "") => (await app.handler(new Request(`${url}?q=${q}`, { headers }))).json();
    const share = (item: object, published = true) => app.handler(new Request(url, {
      method: "POST", headers, body: JSON.stringify({ ...item, published }),
    }));
    docs.run(`CREATE TABLE docs(doc_id TEXT, name TEXT, trashed INTEGER);
      CREATE TABLE chunks(doc_id TEXT, chunk_index INTEGER, content TEXT);
      INSERT INTO docs VALUES ('d1', 'Launch', 0), ('d2', 'Old launch', 1);
      INSERT INTO chunks VALUES ('d1', 1, 'midday'), ('d1', 0, 'Friday'), ('d2', 0, 'secret');`);
    const sessions = new SessionStore(db);
    await sessions.setKv("portal:role:editor", "admin");
    await sessions.setKv("portal:role:reader", "user");
    const member = await sessions.createSession({ profileName: "reader", source: "portal", userId: "member", chatId: "notes" });
    const tools = new ToolRegistry();
    tools.registerAll(createContextTools({ profileHome: root, sessions, path }));
    const search = async (query: string) => {
      const result = await tools.call("search_context", { query }, {
        sessionId: member.id, profileName: "reader", platform: "portal", restricted: true, profileHome: root, cwd: root,
      }) as { results: { snippet: string }[] };
      return result.results.map(hit => hit.snippet);
    };
    const log = new PlatformLog(sessions);
    const rootPost = { platform: "slack", profile: "work", channel: "C1", messageId: "1.0", kind: "message" } as const;
    await log.record({ ...rootPost, text: "Launch", raw: { channel_type: "group", note: "secret" } });
    await log.record({ ...rootPost, threadId: "1.0", messageId: "2.0", text: "secret" });
    await log.record({ ...rootPost, messageId: "2.0", kind: "edited", text: "Ready" });
    await log.record({ ...rootPost, threadId: "1.0", messageId: "3.0", text: "secret" });
    await log.record({ ...rootPost, messageId: "3.0", kind: "deleted" });
    await log.record({ ...rootPost, kind: "decision", text: "secret" });
    await log.record({ ...rootPost, channel: "C2", text: "other channel" });
    await log.record({ ...rootPost, profile: "default", text: "other profile" });
    const doc = { source: "doc", profile: "work", channel: "", id: "d1" };
    const thread = { source: "slack", profile: "work", channel: "C1", id: "1.0" };
    // Slack can give a group DM a C-prefixed ID just like a channel. Older imports may lack a type.
    for (const [channel, type] of [["D1", "im"], ["C3", "mpim"], ["G4", null]] as const) {
      await log.record({ ...rootPost, channel, text: "confidential", raw: { channel_type: type } });
      await log.record({ ...rootPost, channel, messageId: "2.0", threadId: "1.0", kind: "sent", text: "confidential reply" });
    }
    await log.record({ ...rootPost, channel: "C3", messageId: "3.0", text: "confidential", raw: { channel_type: "channel" } });
    expect(await list("confidential")).toEqual([]);
    for (const channel of ["D1", "C3", "G4"]) expect((await share({ ...thread, channel })).status).toBe(404);
    expect(await list("secret")).toEqual([]);
    expect(await list("friday")).toMatchObject([{ ...doc, published: false }]);
    expect(await list("ready")).toMatchObject([{ ...thread, published: false }]);
    expect((await share({ ...doc, profile: "../profiles/work" })).status).toBe(404);
    expect((await share({ ...doc, id: "d2" })).status).toBe(404);
    expect(await list()).toEqual([]);
    for (const item of [doc, thread]) expect((await share(item)).status).toBe(200);
    docs.run("UPDATE chunks SET content = 'new revision'");
    await log.record({ ...rootPost, messageId: "4.0", threadId: "1.0", text: "later" });
    for (const item of [doc, thread]) expect((await share(item)).status).toBe(200);
    expect(await list()).toHaveLength(2);
    expect(await search("Friday")).toEqual([expect.stringContaining("midday")]);
    expect(await search("Ready")).toEqual([expect.stringContaining("Launch")]);
    expect(await search("secret OR other OR later OR revision")).toEqual([]);
    // Demote the publisher after authorization while the POST body is still arriving.
    const body = new ReadableStream({
      pull(controller) {
        store.setRole("editor", "user");
        controller.enqueue(Buffer.from(JSON.stringify({ ...thread, published: false })));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const pending = app.handler(new Request(url, { method: "POST", headers, body }));
    expect((await pending).status).toBe(403);
    expect(await search("Ready")).toHaveLength(1);
    store.setRole("editor", "admin");
    docs.run("DELETE FROM docs");
    for (const item of [doc, thread]) expect((await share(item, false)).status).toBe(200);
    expect(await search("Friday OR Ready")).toEqual([]);
  } finally {
    app.close();
    docs.close();
    store.close();
    await db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
