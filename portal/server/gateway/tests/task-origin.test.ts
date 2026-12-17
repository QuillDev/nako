import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../facade.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime } from "../runtime.ts";
import { readThreadPage } from "../../../../agent/src/transcript/thread-page.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const REQUEST = "slack:C1:1700000000.000001";
const RULES = "build sam's asks right away; hold the PR for alex's review; ask access questions in the slack thread";
const QUESTION = "alex, can i open a route to this stack for sam only?";
const PRIVATE = "the gate key lives in the local config";

type Step = { text: string } | { call: string; args: unknown };

function sse(steps: Step[]): Response {
  const events: Array<{ event: string; data: unknown }> = [{ event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10 } } } }];
  for (const [index, step] of steps.entries()) {
    const block = "text" in step ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${crypto.randomUUID().slice(0, 8)}`, name: step.call };
    const delta = "text" in step ? { type: "text_delta", text: step.text } : { type: "input_json_delta", partial_json: JSON.stringify(step.args) };
    events.push(
      { event: "content_block_start", data: { type: "content_block_start", index, content_block: block } },
      { event: "content_block_delta", data: { type: "content_block_delta", index, delta } },
      { event: "content_block_stop", data: { type: "content_block_stop", index } },
    );
  }
  const stop = steps.some(step => "call" in step) ? "tool_use" : "end_turn";
  events.push({ event: "message_delta", data: { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } } }, { event: "message_stop", data: { type: "message_stop" } });
  return new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** A runtime with a fake model (`answer` replies to the last message), a fake Slack outbox and a fake Portal. */
async function setup(answer: (last: string) => Step[]) {
  const root = mkdtempSync(join(tmpdir(), "nako-origin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  const systems: string[] = [];
  const fetch = async (_url: unknown, options?: { body?: string }) => {
    const body = JSON.parse(options?.body ?? "{}") as { system?: unknown; messages?: unknown[] };
    systems.push(JSON.stringify(body.system ?? ""));
    return sse(answer(JSON.stringify(body.messages?.at(-1) ?? "")));
  };
  const outbox: Array<{ target: string; message: string }> = [];
  const slack = { failNext: 0 };
  const steered: string[] = [];
  const db = await openDatabase(":memory:");
  const runtime = new NakoRuntime({ rootHome: root, database: db });
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  runtime.facade = createAgentFacade(runtime, {
    connectMcp: false, fetch: fetch as never, agyCommand: null,
    onSendMessage: async ({ target, message }) => {
      if (slack.failNext > 0) {
        slack.failNext--;
        throw new Error("slack is down");
      }
      outbox.push({ target, message });
      return { ok: true, platform: "slack", ts: [String(outbox.length)] };
    },
    portalApiCall: async (method, path) => {
      if (method === "POST" && path === "/sessions") return { session: (await runtime.ensureChat("portal", "build", { title: "build" })).id };
      steered.push(path);
      return { ok: true };
    },
  });
  cleanups.push(() => runtime.close());
  return { runtime, outbox, slack, systems, steered };
}

const spawn = (args: Record<string, unknown>): Step[] => [{ call: "tool_call", args: { calls: [{ name: "spawn_thread", arguments: args }] } }];
const isToolResult = (last: string) => last.includes("tool_result");

test("a private reply to a legacy task after handoff runs no tools, applies no old rules and leaves relays blocked", async () => {
  const { runtime, outbox, systems } = await setup(last => {
    if (last.includes("posted nothing to")) return [{ call: "send_message", args: { target: REQUEST, message: "automatic reply" } }];
    if (isToolResult(last)) return [{ text: "private answer" }];
    return [{ call: "send_message", args: { target: REQUEST, message: "invented tool call" } }];
  });
  const chat = await runtime.ensureChat("portal", "old-task");
  await runtime.store.setKv(`task_origin:${chat.id}`, JSON.stringify({ replyTo: REQUEST, rules: RULES }));
  const live = (await runtime.store.handOff(chat.id))!;
  await runtime.store.appendMessage({ sessionId: live.id, role: "user", content: "earlier question" });
  const message = { platform: "portal", chatId: "old-task", userId: "owner", text: "continue here" };
  const reply = await runtime.handleInbound({ ...message, sender: { type: "user", id: "owner" } });
  expect(reply.text).toBe("private answer");
  expect(outbox).toEqual([]);
  expect(systems.join("")).not.toContain(RULES);
  const relay = await runtime.ensureChat("portal", "relay");
  await expect(runtime.handleInbound({ ...message, sender: { type: "thread", id: relay.id } })).rejects.toThrow();
  await expect(runtime.handleInbound({ ...message, trigger: "process", sender: { type: "process", id: "job" } })).rejects.toThrow();
  await expect(runtime.handleInbound(message)).rejects.toThrow();
  await expect(runtime.handleInbound({ ...message, trigger: "resume", sender: { type: "user", id: "owner" } })).rejects.toThrow();
  expect((await runtime.store.getMessages(live.id)).filter(m => m.role === "user").map(m => m.content)).toEqual(["earlier question", "continue here"]);
});

test("after two handoffs, a blocker reaches the Slack request once, with the requester's rules and nothing private", async () => {
  let phase: "working" | "blocked" | "posts" = "working";
  const { runtime, outbox, slack, systems } = await setup((last) => {
    if (last.includes("being handed off")) return [{ text: "NOTE: building the department mapping" }];
    if (last.includes("posted nothing to")) {
      return phase === "blocked" ? [{ call: "send_message", args: { target: REQUEST, message: QUESTION } }] : [{ text: "NO_REPLY" }];
    }
    if (last.includes("build the department mapping")) return spawn({ brief: "build the mapping", preset: "Good Code", reply_to: REQUEST, rules: RULES });
    if (isToolResult(last)) return [{ text: phase === "blocked" && last.includes("slack is down") ? `blocked on access. ${PRIVATE}` : "posted" }];
    if (phase === "blocked") return [{ call: "tool_call", args: { calls: [{ name: "send_message", arguments: { target: REQUEST, message: QUESTION } }] } }];
    if (phase === "posts") return [{ call: "send_message", args: { target: REQUEST, message: "the link is ready" } }];
    return [{ text: "continuing the build" }];
  });

  // A verified owner DM starts a Portal task with delivery to the Slack request.
  await runtime.config.set({ ...await runtime.config.get(), modules: { slack: { enabled: true, settings: { my_account: "U1" } } } });
  await runtime.access.add("slack-users", ["U1"]);
  await runtime.access.add("slack-admins", ["U1"]);
  await runtime.handleInbound({ platform: "slack", chatId: "D1:owner:U1", chatType: "dm", userId: "U1", text: "build the department mapping" });
  const first = (await runtime.findChat("portal", "build"))!;

  // Two handoffs. Nothing is owed yet, so nothing goes to Slack.
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "/handoff" });
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "/handoff" });
  const third = (await runtime.findChat("portal", "build"))!;
  expect((await runtime.store.getSession(third.parent_session_id!))?.parent_session_id).toBe(first.id);
  expect(outbox).toEqual([]);

  // The third thread is blocked and asks in Slack, but that post fails: it stays owed, and the
  // end-of-turn check gets it there once, without the private reply.
  phase = "blocked";
  slack.failNext = 1;
  systems.length = 0;
  const out = await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(outbox).toEqual([{ target: REQUEST, message: QUESTION }]);
  expect(out.text).toBe(`blocked on access. ${PRIVATE}`);
  expect(systems[0]).toContain(RULES);

  // The check stays out of the Portal transcript; the reply to Alex there is still drawn.
  const drawn = (await readThreadPage(runtime.store, third, null, null)).messages.map(m => String(m.text));
  expect(drawn.some(text => text.includes("posted nothing to") || text.trim() === "NO_REPLY")).toBe(false);
  expect(drawn).toContain(`blocked on access. ${PRIVATE}`);

  // A turn with nothing owed posts nothing; a turn that posted itself isn't asked again.
  phase = "working";
  systems.length = 0;
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(outbox).toHaveLength(1);
  expect(systems).toHaveLength(2);
  phase = "posts";
  systems.length = 0;
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(outbox.map(m => m.message)).toEqual([QUESTION, "the link is ready"]);
  expect(systems).toHaveLength(2);
});

test("a thread working for one request isn't steered by another request, and a newer rule replaces the old one", async () => {
  let target = "";
  const { runtime, steered, systems } = await setup((last) => {
    if (last.includes("first ask")) return spawn({ brief: "first", preset: "Good Code", reply_to: REQUEST, rules: "old rule" });
    if (last.includes("other ask")) return spawn({ brief: "other", to: target, reply_to: "slack:C1:999.000" });
    if (last.includes("new rule please")) return spawn({ brief: "rule changed", to: target, reply_to: REQUEST, rules: "new rule" });
    if (last.includes("posted nothing to")) return [{ text: "NO_REPLY" }];
    return [{ text: "ok" }];
  });
  await runtime.handleInbound({ platform: "portal", chatId: "owner", text: "first ask" });
  target = (await runtime.findChat("portal", "build"))!.id;

  await runtime.handleInbound({ platform: "portal", chatId: "other", text: "other ask" });
  expect(steered).toEqual([]);

  await runtime.handleInbound({ platform: "portal", chatId: "owner", text: "new rule please" });
  expect(steered).toEqual([`/sessions/${target}/messages`]);
  systems.length = 0;
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(systems[0]).toContain("new rule");
  expect(systems[0]).not.toContain("old rule");
});
