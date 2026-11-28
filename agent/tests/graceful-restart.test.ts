import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { GatewayPool } from "../src/gateway/pool.ts";
import { createAgentFacade } from "../src/agent/facade.ts";
import { ensureProfileDirs } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import { NakoRuntime, type TurnOutput } from "../src/runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function sse(events: unknown[]): Response {
  const body = events.map((data) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const toolUse = (id: string, command: string) =>
  sse([
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "terminal" } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command }) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);

const reply = (text: string) =>
  sse([
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);

type Block = { type: string; text?: string; content?: unknown };
type Sent = { messages: Array<{ role: string; content: Block[] | string }> };

/**
 * A fake Anthropic API: the first message in a chat asks for a terminal command, and once the
 * command's result is in the transcript it answers with the text it saw in that result.
 */
function fakeModel(commands: Record<string, string>) {
  const requests: Sent[] = [];
  const fetch = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Sent;
    requests.push(body);
    const blocks = body.messages.flatMap((m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content));
    const result = blocks.findLast((b) => b.type === "tool_result");
    if (result) return reply(`saw: ${JSON.stringify(result.content)}`);
    const asked = blocks.findLast((b) => b.type === "text" && b.text && commands[b.text.trim()]);
    return toolUse(`toolu_${requests.length}`, commands[asked!.text!.trim()]!);
  };
  return { fetch, requests };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-restart-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureProfileDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  writeFileSync(join(root, "config.yaml"), "model:\n  provider: anthropic\n  default: claude-sonnet-5-5\n", "utf8");
  const dbPath = join(root, "state.db");
  const start = async (fetch: unknown) => {
    const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(dbPath), profile: "default" });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fetch as never, agyCommand: null });
    return runtime;
  };
  return { root, start };
}

/** Resolves once `check` holds, polling briefly. */
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

async function resumeAndWait(runtime: NakoRuntime, platform: string, chatId: string): Promise<TurnOutput> {
  const { promise, resolve } = Promise.withResolvers<TurnOutput>();
  const resumed = await runtime.resumePaused((p, c) => (p === platform && c === chatId ? { finished: (_s, out) => resolve(out) } : undefined));
  expect(resumed).toHaveLength(1);
  return promise;
}

test("a restart lets a running tool finish, then the next start continues the turn from its result", async () => {
  const { root, start } = setup();
  const marker = join(root, "finished.txt");
  const model = fakeModel({ "run the slow job": `sleep 0.5; echo slow-job-output > ${marker}; cat ${marker}`, "say hi": "echo hi" });

  const first = await start(model.fetch);
  const running = first.handleInbound({ platform: "portal", chatId: "chat-a", text: "run the slow job" });
  await until(() => model.requests.length === 1);
  const drained = first.drain(10_000);
  // A message that arrives while Nako is stopping is kept and answered after the restart.
  const late = await first.handleInbound({ platform: "portal", chatId: "chat-b", text: "say hi" });
  expect(late.paused).toBe(true);
  expect(await drained).toEqual({ paused: 2, forced: 0 });
  expect((await running).paused).toBe(true);
  expect(existsSync(marker)).toBe(true);
  // The stopping Nako never asked the model what to do with the result.
  expect(model.requests).toHaveLength(1);
  await first.close();

  const second = await start(model.fetch);
  cleanups.push(() => second.close());
  const { promise: bothDone, resolve } = Promise.withResolvers<Record<string, TurnOutput>>();
  const outputs: Record<string, TurnOutput> = {};
  const resumed = await second.resumePaused((_platform, chatId) => ({
    finished: (_s, out) => {
      outputs[chatId] = out;
      if (Object.keys(outputs).length === 2) resolve(outputs);
    },
  }));
  expect(resumed).toHaveLength(2);
  const done = await bothDone;
  expect(done["chat-a"]).toMatchObject({ outcome: "success" });
  expect(done["chat-a"]!.text).toContain("slow-job-output");
  expect(done["chat-b"]).toMatchObject({ outcome: "success" });
  expect(done["chat-b"]!.text).toContain("hi");
  // Each resume is one-shot: a later start finds nothing left to continue.
  expect(await second.pausedTurns()).toEqual([]);
});

test("a tool still running at the time limit is stopped, and the turn continues after the restart knowing why", async () => {
  const { start } = setup();
  const model = fakeModel({ "run forever": "sleep 30" });

  const first = await start(model.fetch);
  const running = first.handleInbound({ platform: "portal", chatId: "chat-c", text: "run forever" });
  await until(() => model.requests.length === 1);
  await Bun.sleep(100);
  expect(await first.drain(300)).toEqual({ paused: 1, forced: 1 });
  expect((await running).paused).toBe(true);
  await first.close();

  const second = await start(model.fetch);
  cleanups.push(() => second.close());
  const out = await resumeAndWait(second, "portal", "chat-c");
  expect(out.outcome).toBe("success");
  expect(out.text).toContain("Nako restarted");
});

test("three releases overlap, new chats finish immediately and each retiring owner stays through delivery", async () => {
  const { root } = setup();
  const gate = (name: string) => `touch ${root}/${name}.started; while [ ! -f ${root}/${name}.release ]; do sleep 0.05; done; echo ${name}-done`;
  const model = fakeModel({ first: gate("first"), second: gate("second"), fresh: "echo fresh-done" });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: async request => model.fetch("", { body: await request.text() }) });
  cleanups.push(() => server.stop(true));
  writeFileSync(join(root, "config.yaml"), `model:
  provider: anthropic
  default: claude-sonnet-5-5
  base_url: ${server.url.origin}
`);
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(join(root, "state.db")) });
  cleanups.push(() => runtime.close());
  const pool = new GatewayPool({ root, portalDir: join(root, "portal"), connectMcp: false,
    sendMessage: async () => ({}), runCron: async () => null, event: () => undefined, changed: () => undefined });
  const delivered = Promise.withResolvers<void>();
  cleanups.push(async () => {
    for (const name of ["first", "second"]) writeFileSync(join(root, name + ".release"), "");
    delivered.resolve();
    await pool.close();
  });
  const source = resolvePath(import.meta.dir, "..");
  const release = (version: string) => {
    const directory = join(root, version, "agent");
    mkdirSync(directory, { recursive: true });
    cpSync(join(source, "src"), join(directory, "src"), { recursive: true });
    symlinkSync(join(source, "node_modules"), join(directory, "node_modules"), "dir");
    writeFileSync(join(root, version, "VERSION"), version);
    return directory;
  };
  const firstGateway = await pool.handoff(release("1.0"));
  runtime.acquireGateway = session => pool.acquire(session);
  const start = (chatId: string, finished?: () => Promise<void>) =>
    runtime.handleInbound({ platform: "portal", chatId, text: chatId, title: chatId }, { finished });

  const first = start("first", () => delivered.promise);
  await until(() => existsSync(join(root, "first.started")));
  const middle = await pool.handoff(release("2.0"));
  expect(middle.retiring[0]).toMatchObject({ instance: firstGateway.instance,
    threads: [{ title: "first", tools: ["terminal"] }] });
  const second = start("second");
  await until(() => existsSync(join(root, "second.started")));
  await expect(pool.handoff(root)).rejects.toThrow();
  expect(pool.state().instance).toBe(middle.instance);
  const green = await pool.handoff(release("3.0"));
  expect(green.version).toBe("3.0");
  expect(green.retiring.map(slot => slot.version)).toEqual(["1.0", "2.0"]);
  expect(new Set([firstGateway.instance, middle.instance, green.instance]).size).toBe(3);
  expect(green.retiring.map(slot => slot.threads[0]?.title)).toEqual(["first", "second"]);
  expect((await start("fresh")).text).toContain("fresh-done");
  writeFileSync(join(root, "second.release"), "");
  expect((await second).text).toContain("second-done");
  expect(pool.state().retiring.map(slot => slot.instance)).toEqual([firstGateway.instance]);
  await runtime.handleInbound({ platform: "portal", chatId: "first", text: "keep going" });
  writeFileSync(join(root, "first.release"), "");
  await until(() => pool.state().retiring[0]?.threads[0]?.tools.length === 0);
  expect(pool.state().retiring[0]?.instance).toBe(firstGateway.instance);
  const [fourth, fifth] = await Promise.all([pool.handoff(release("4.0")), pool.handoff(release("5.0"))]);
  expect([fourth.version, fifth.version, pool.state().version]).toEqual(["4.0", "5.0", "5.0"]);
  expect(pool.state().retiring.map(slot => slot.version)).toEqual(["1.0"]);
  delivered.resolve();
  expect((await first).text).toContain("first-done");
  expect(pool.state().retiring).toEqual([]);
  await until(() => [firstGateway, middle].every(gateway => {
    try { process.kill(Number(gateway.instance), 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }));
  const firstSession = await runtime.findChat("portal", "first");
  expect((await runtime.store.getMessages(firstSession!.id)).filter(row => row.role === "user").map(row => row.content)).toContain("keep going");
  for (const name of ["first", "second", "fresh"]) {
    const session = await runtime.findChat("portal", name);
    const replies = (await runtime.store.getMessages(session!.id)).filter(row => row.role === "assistant" && row.finish_reason === "end_turn");
    expect(replies).toHaveLength(1);
  }
}, 20_000);
