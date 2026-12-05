import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../src/agent/facade.ts";
import { ensureProfileDirs } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import { readThreadPage } from "../src/transports/thread-page.ts";
import { NakoRuntime } from "../src/runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function reply(text: string, inputTokens = 10): Response {
  const events = [
    { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: inputTokens } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
  return new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function setup(config: string, fill = "", answers = ["NOTE: finish the importer, next step is the CSV parser", "picking up the CSV parser"], promptSizes: number[] = []) {
  const root = mkdtempSync(join(tmpdir(), "nako-handoff-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureProfileDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  writeFileSync(join(root, "config.yaml"), `model:\n  provider: anthropic\n  default: claude-sonnet-5-5\n${config}`, "utf8");
  const wires: string[] = [];
  const fetch = async (_url: unknown, options?: { body?: string }) => {
    wires.push(options?.body ?? "");
    return reply(answers.shift() ?? "extra", promptSizes.shift() ?? 10);
  };
  const db = await openDatabase(":memory:");
  const runtime = new NakoRuntime({ rootHome: root, database: db, profile: "default" });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fetch as never, agyCommand: null });
  cleanups.push(() => runtime.close());
  const first = await runtime.ensureChat("portal", "chat-1", { title: "importer" });
  for (const [role, content] of [["user", "build the importer"], ["assistant", "on it"], ["user", `use the vendor format${fill}`], ["assistant", "done with the reader"]]) {
    await runtime.store.appendMessage({ sessionId: first.id, role: role!, content: content! });
  }
  return { runtime, first, wires };
}

// Past the 400k-token cap compaction uses (about 4 chars a token), whatever the model's window.
const FULL = " x".repeat(850_000);

test("a full chat hands off to a linked thread that starts from Nako's note and answers the new message", async () => {
  const { runtime, first, wires } = await setup("", FULL);

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });

  expect(out.text).toBe("picking up the CSV parser");
  const old = await runtime.store.getSession(first.id);
  expect(old?.end_reason).toBe("handoff");
  const next = await runtime.findChat("portal", "chat-1");
  expect(next?.id).not.toBe(first.id);
  expect(next).toMatchObject({ parent_session_id: first.id, title: "importer" });
  const contents = (await runtime.store.getMessages(next!.id)).map((m) => m.content ?? "");
  expect(contents[0]).toContain("NOTE: finish the importer");
  expect(contents[0]).toContain(first.id);
  expect(contents[1]).toBe("now do the CSV parser");
  expect(contents.at(-1)).toBe("picking up the CSV parser");
  // A portal refresh from the original question reads through the handoff without dropping it.
  const question = (await runtime.store.getMessages(first.id)).find(m => m.content === "now do the CSV parser")!;
  let since: number | undefined = question.id;
  const said: unknown[] = [];
  while (since) {
    const page = await readThreadPage(runtime.store, next!, null, since);
    said.push(...page.messages.filter(m => m.role !== "tool" && (m.origin as { type?: string } | undefined)?.type !== "handoff").map(m => m.text));
    since = page.next;
  }
  expect(said).toEqual(["now do the CSV parser", "picking up the CSV parser"]);
  // The new thread's request carries the note, not the old transcript.
  expect(wires[1]).toContain("NOTE: finish the importer");
  expect(wires[1]).not.toContain("use the vendor format");
});

test("a chat below the line stays put; /handoff, with or without a goal, hands off right away; handoff: false keeps the chat", async () => {
  const below = await setup("");
  await below.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });
  expect((await below.runtime.findChat("portal", "chat-1"))?.id).toBe(below.first.id);

  const goal = await setup("");
  await goal.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "/handoff move on to the parser" });
  expect((await goal.runtime.store.getSession(goal.first.id))?.end_reason).toBe("handoff");
  expect(goal.wires[0]).toContain("move on to the parser");

  const bare = await setup("");
  await bare.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "/handoff" });
  expect((await bare.runtime.store.getSession(bare.first.id))?.end_reason).toBe("handoff");
  const next = await bare.runtime.findChat("portal", "chat-1");
  const seeded = (await bare.runtime.store.getMessages(next!.id)).map((m) => m.content ?? "");
  expect(seeded[0]).toContain("NOTE: finish the importer");
  expect(seeded).not.toContain("/handoff");

  const off = await setup("compression:\n  handoff: false\n", FULL);
  await off.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });
  expect((await off.runtime.findChat("portal", "chat-1"))?.id).toBe(off.first.id);
});

test("history_query shows the owner every chat, a coworker only their own, and refuses writes", async () => {
  const { createHistoryTools } = await import("../src/tools/history.ts");
  const { SessionStore } = await import("../src/db/sessions.ts");
  const { AccessStore } = await import("../src/db/access.ts");
  const dir = mkdtempSync(join(tmpdir(), "nako-history-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.db");
  const db = await openDatabase(path);
  cleanups.push(() => db.close());
  const store = new SessionStore(db);
  const mine = await store.createSession({ source: "slack", userId: "U1", chatId: "c1" });
  const theirs = await store.createSession({ source: "slack", userId: "U2", chatId: "c2" });
  const portal = await store.createSession({ source: "portal", chatId: "p1" });
  await store.appendMessage({ sessionId: mine.id, role: "user", content: "premio from one", sender: { type: "user", id: "U1" } });
  await store.appendMessage({ sessionId: theirs.id, role: "user", content: "premio from two", sender: { type: "user", id: "U2" } });
  const tool = createHistoryTools({ path, sessions: store, access: new AccessStore(store) }).find((t) => t.name === "history_query")!;
  const query = { sql: "SELECT m.content FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH 'premio' ORDER BY m.id", params: [], limit: 10, max_cell: 4000 };
  const as = (sessionId: string, platform: string) => ({ sessionId, platform, profileName: "default", profileHome: dir, cwd: dir });

  expect(((await tool.execute(query as never, as(portal.id, "portal"))) as { rows: unknown[][] }).rows).toEqual([["premio from one"], ["premio from two"]]);
  expect(((await tool.execute(query as never, as(mine.id, "slack"))) as { rows: unknown[][] }).rows).toEqual([["premio from one"]]);
  expect(await tool.execute({ ...query, sql: "DELETE FROM messages" } as never, as(portal.id, "portal"))).toMatchObject({ error: expect.any(String) });

  // Slack traffic: the owner sees all of it; a coworker sees what they sent and their own DM with Nako.
  const { PlatformLog } = await import("../src/db/platform-log.ts");
  const log = new PlatformLog(store);
  await log.record({ profile: "default", platform: "slack", kind: "message", channel: "c1", userId: "U1", text: "slack premio from one" });
  await log.record({ profile: "default", platform: "slack", kind: "sent", channel: "c1", userId: "BOT", text: "slack premio reply to one" });
  await log.record({ profile: "default", platform: "slack", kind: "message", channel: "c2", userId: "U2", text: "slack premio from two" });
  const slack = { ...query, sql: "SELECT text FROM platform_events WHERE text LIKE '%premio%' ORDER BY id" };
  expect(((await tool.execute(slack as never, as(portal.id, "portal"))) as { rows: unknown[][] }).rows).toHaveLength(3);
  expect(((await tool.execute(slack as never, as(mine.id, "slack"))) as { rows: unknown[][] }).rows).toEqual([["slack premio from one"], ["slack premio reply to one"]]);
  expect(await store.getMessages(theirs.id)).toHaveLength(1);
});

test("switching models hands off on the next turn, with the note written by the model the chat left", async () => {
  const { runtime, first, wires } = await setup("");
  await runtime.facade.setSessionModel("default", first.id, { provider: "anthropic", model: "claude-haiku-4-5" });

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "keep going" });

  expect(out.text).toBe("picking up the CSV parser");
  expect((await runtime.store.getSession(first.id))?.end_reason).toBe("handoff");
  const next = await runtime.findChat("portal", "chat-1");
  expect(next).toMatchObject({ parent_session_id: first.id, model: "claude-haiku-4-5" });
  expect(JSON.parse(wires[0]!).model).toBe("claude-sonnet-5-5");
  expect(JSON.parse(wires[1]!).model).toBe("claude-haiku-4-5");

  // The new thread's next message doesn't hand off again.
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "and then?" });
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(next!.id);
});

test("switching away and back before the next message keeps the chat where it is", async () => {
  const { runtime, first } = await setup("");
  await runtime.facade.setSessionModel("default", first.id, { provider: "anthropic", model: "claude-haiku-4-5" });
  await runtime.facade.setSessionModel("default", first.id, { provider: "anthropic", model: "claude-sonnet-5-5" });
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "keep going" });
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(first.id);
});

test("a turn the provider measured near the line hands off on the next message's first check, though the stored text is short", async () => {
  // The line is 400k (the cap, under 80% of this 1M window). The first turn came back measured at 390k:
  // under the line by itself, but with room for the reply the next request would pass it.
  const { runtime, first, wires } = await setup("", "", ["sure", "NOTE: finish the importer, next step is the CSV parser", "picking up the CSV parser"], [390_000]);
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "short question" });
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(first.id);

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });

  expect(out.text).toBe("picking up the CSV parser");
  expect((await runtime.store.getSession(first.id))?.end_reason).toBe("handoff");
  expect(wires).toHaveLength(3);
});
