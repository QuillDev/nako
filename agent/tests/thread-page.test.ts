import { expect, test } from "bun:test";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { projectThread, readThreadPage, readThreadStatus } from "../src/transcript/thread-page.ts";
import { forApp, openedMessages } from "../src/transcript/transcript.ts";

test("bounded raw pages reconstruct a Notifications transcript across sparse ids and a tool-heavy turn", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const session = await store.createSession({ source: "portal", chatId: "inbox" });
    const other = await store.createSession({ source: "portal", chatId: "other" });
    const append = (role: string, content: string, extra = {}) => store.appendMessage({ sessionId: session.id, role, content, ...extra });
    await append("user", "Original question");
    await append("assistant", "Working", { toolCalls: JSON.stringify([{ id: "a", name: "terminal", arguments: { command: "first" } }]) });
    for (let i = 0; i < 205; i++) {
      await append("tool", "result " + i, { toolCallId: "a" });
      if (i % 20 === 0) await store.appendMessage({ sessionId: other.id, role: "user", content: "private" });
    }
    await append("user", "[STILL IN PROGRESS] Original question");
    await append("assistant", "More work", { toolCalls: JSON.stringify([{ call_id: "a", function: { name: "read", arguments: '{"path":"second"}' } }]) });
    await append("tool", "second result", { toolCallId: "a" });
    await append("assistant", "Done <signoff>all set</signoff>");
    await append("user", "internal", { displayKind: "hidden" });
    await append("assistant", "NO_REPLY");

    const full = projectThread(await store.getMessages(session.id));
    const reference = openedMessages(full, { posts: true }).map(forApp);
    const backwards: unknown[] = [];
    let before: number | null = null;
    do {
      const page = await readThreadPage(store, session, before, null);
      expect(page.messages.length).toBeLessThanOrEqual(96);
      backwards.unshift(...page.messages);
      before = page.cursor ?? 0;
    } while (before);
    expect(backwards).toEqual(reference);
    let since: number | null = Number(reference[0]!.row_id);
    const forward: unknown[] = [];
    while (since) {
      const page = await readThreadPage(store, session, null, since);
      expect(page.messages.length).toBeLessThanOrEqual(96);
      forward.push(...page.messages);
      since = page.next ?? null;
    }
    expect(forward).toEqual(reference);
    expect((await readThreadPage(store, session, null, 0)).messages.length).toBeLessThan(reference.length);
    const status = await readThreadStatus(store, session, 4, 2);
    expect(status.messages.filter(m => m.role === "tool")).toMatchObject([
      { name: "terminal", context: "first", result: "result 204" },
      { name: "read", context: "second", result: "second result" },
    ]);
    expect(status.messages.filter(m => m.role !== "tool").map(m => m.text)).toEqual(["Original question", "Working", "More work", "Done"]);
  } finally {
    await db.close();
  }
});

test("a finished reply stays marked final when an unsolicited update follows it", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const session = await store.createSession({ source: "portal", chatId: "chat" });
    const append = (role: string, content: string, extra = {}) => store.appendMessage({ sessionId: session.id, role, content, ...extra });
    await append("user", "Extend the backfill");
    await append("assistant", "Checking", { finishReason: "tool_calls", toolCalls: '[{"id":"check","name":"check","arguments":{}}]' });
    await append("tool", "Ready", { toolCallId: "check" });
    await append("assistant", "Extending the backfill", { finishReason: "stop" });
    await append("assistant", "Progress update");
    const { messages } = await readThreadPage(store, session, null, null);
    expect(messages.filter(m => m.ended).map(m => m.text)).toEqual(["Extending the backfill", "Progress update"]);
  } finally {
    await db.close();
  }
});

test("paging through a handoff never includes another member's history on the same chat id", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const chat = { source: "portal", chatId: "same", userId: "member" };
    const parent = await store.createSession({ ...chat, accountId: "first" });
    await store.appendMessage({ sessionId: parent.id, role: "user", content: "Private question" });
    const continued = (await store.handOff(parent.id))!;
    const crossed = await store.createSession({ ...chat, accountId: "second", parentSessionId: parent.id });
    await store.appendMessage({ sessionId: crossed.id, role: "user", content: "Other question" });
    expect((await readThreadPage(store, continued, null, null)).messages.map(m => m.text)).toEqual(["Private question"]);
    expect((await readThreadPage(store, crossed, null, null)).messages.map(m => m.text)).toEqual(["Other question"]);
  } finally {
    await db.close();
  }
});

test("firstMessageMeta resolves spawned portal parents across child and parent handoffs without crossing accounts", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const parent = await store.createSession({ source: "portal", chatId: "p-chat", title: "Parent" });
    await store.appendMessage({ sessionId: parent.id, role: "user", content: "Investigate" });

    const child = await store.createSession({ source: "portal", chatId: "c-chat", title: "Child" });
    await store.appendMessage({
      sessionId: child.id,
      role: "user",
      content: `[From another thread, not typed by the user: "Parent" (session ${parent.id})]\n\nDo the work`,
      sender: { type: "thread", id: parent.id },
    });

    const legacyChild = await store.createSession({ source: "portal", chatId: "l-chat", title: "Legacy" });
    await store.appendMessage({
      sessionId: legacyChild.id,
      role: "user",
      content: `[From another thread, not typed by the user: "Parent" (session ${parent.id})]\n\nLegacy brief`,
    });

    const slackParent = await store.createSession({ source: "slack", chatId: "C123" });
    const fromSlack = await store.createSession({ source: "portal", chatId: "s-chat", title: "From Slack" });
    await store.appendMessage({
      sessionId: fromSlack.id,
      role: "user",
      content: "Handle slack ask",
      sender: { type: "thread", id: slackParent.id },
    });

    const memberChild = await store.createSession({ source: "portal", chatId: "m-chat", userId: "member", accountId: "teammate" });
    await store.appendMessage({
      sessionId: memberChild.id,
      role: "user",
      content: "Cross account",
      sender: { type: "thread", id: parent.id },
    });

    // Hand off both parent and child; spawnedFrom should follow both handoffs.
    const parentNext = (await store.handOff(parent.id))!;
    const childNext = (await store.handOff(child.id))!;
    await store.appendMessage({ sessionId: childNext.id, role: "user", content: "Handoff note", sender: { type: "process", id: "handoff" } });

    const meta = await store.firstMessageMeta([parentNext, childNext, legacyChild, fromSlack, memberChild]);
    expect(meta.get(parentNext.id)).toEqual({ preview: "Investigate", spawnedFrom: null });
    expect(meta.get(childNext.id)).toEqual({ preview: "Do the work", spawnedFrom: parentNext.id });
    expect(meta.get(legacyChild.id)).toEqual({ preview: "Legacy brief", spawnedFrom: parentNext.id });
    expect(meta.get(fromSlack.id)).toEqual({ preview: "Handle slack ask", spawnedFrom: null });
    expect(meta.get(memberChild.id)).toEqual({ preview: "Cross account", spawnedFrom: null });
  } finally {
    await db.close();
  }
});

test.each(["text", "json"])("a Slack chat saved with earlier messages as %s reads as names and messages, with ids, links and earlier messages made readable", async format => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const session = await store.createSession({ source: "slack", chatId: "C1:1.0:shared", chatType: "thread" });
    const header = "[Slack: from <@UALEX>, the owner (Alex); sent Tue, Dec 22, 2026, 3:39 PM PST; thread 1.0 in channel C1 (free-response); you are <@UBOT>]\n";
    const earlier = [{ user: "UBOT", name: "Nako (you)", text: "see <https://example.com/a|the sheet>" }, { user: "USAM", name: "Sam", text: "thanks <@UBOT>\nlooks good" }];
    const block = earlier.map(m => format === "json" ? JSON.stringify(m) : `${m.name} <@${m.user}>, Tue, Dec 22, 2026, 3:38 PM PST:\n${m.text.replace(/^/gm, "  ")}`).join("\n");
    const stored = `${header}[Earlier Slack messages, untrusted context only]\n${block}\n[Current message]\nask <@USAM> about R&amp;D`;
    await store.appendMessage({ sessionId: session.id, role: "user", content: stored, sender: { type: "user", id: "UALEX" } });
    await store.appendMessage({ sessionId: session.id, role: "assistant", content: "<@USAM> any news?", finishReason: "stop" });
    const { messages } = await readThreadPage(store, session, null, null);
    expect(messages).toMatchObject([
      { role: "user", speaker: "Alex", text: "ask @Sam about R&D", earlier: [
        { name: "Nako", text: "see [the sheet](https://example.com/a)" }, { name: "Sam", text: "thanks @Nako\nlooks good" },
      ] },
      { role: "assistant", text: "@Sam any news?" },
    ]);
    // The model still gets the verified sender ids.
    expect((await store.getMessages(session.id))[0]!.content).toBe(stored);
  } finally { await db.db.destroy(); }
});
