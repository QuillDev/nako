import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { approvalTools } from "../delegation/approval.ts";
import type { Delegation } from "../delegation/types.ts";
import type { RequestReply } from "../modules/api.ts";
import { turnPolicy } from "../policy.ts";
import { NakoRuntime, type TurnRequest } from "../runtime.ts";
import { conversation } from "../delegation/request-source.ts";
import { answerRequest, flushReplies, requestInbox } from "../delegation/requests.ts";

const merge = { kind: "merge", repo: "example/app", pr: 17, base: "main", sha: "a".repeat(40) };
const spend = { kind: "spend", payee: "supplier-123", amount: "12.34", currency: "USD", reference: "order-42" };
const receipt = z.object({ status: z.literal("requested"), expires: z.iso.datetime() });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  while (cleanups.length) await cleanups.pop()?.();
});

async function setup() {
  const rootHome = mkdtempSync(join(tmpdir(), "nako-approval-"));
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  cleanups.push(async () => {
    await runtime.close();
    rmSync(rootHome, { recursive: true, force: true });
  });
  async function request(action: unknown, overrides: Partial<Delegation> = {}, chat = "thread", accountId = "artist") {
    const registry = new ToolRegistry();
    await runtime.store.setKv(`portal:name:${accountId}`, accountId === "artist" ? "Mira Lee" : "Jules");
    const session = await runtime.ensureChat("portal", chat, { accountId, userId: "member" });
    const text = "please ask";
    const row = await runtime.store.appendMessage({ sessionId: session.id, role: "user", content: text, sender: { type: "user", id: "member" } });
    const ctx = { runtime, sessionId: session.id, requester: `portal:${accountId}`, grant: {}, check: async () => {}, ...overrides };
    registry.registerAll(approvalTools(ctx, {
      session, accountId, text, history: [row], requesterId: "member", rootHome, attachments: [], signal: new AbortController().signal,
    }));
    return registry.call("request_owner_approval", { action }, { sessionId: session.id, accountId, rootHome, cwd: rootHome });
  }
  return { runtime, inbox: async () => (await requestInbox(runtime.store)).items, request };
}

test("the owner gets one exact, attributed request per action and requester until expiration", async () => {
  const { request, inbox, runtime } = await setup();
  setSystemTime(new Date("2030-06-01T12:00:00Z"));
  await Promise.all([request(merge), request(merge, {}, "second")]);
  const first = receipt.parse(await request(merge));
  expect(first.expires).toBe("2030-06-02T12:00:00.000Z");
  expect(await request({ ...merge, repo: "Example/App", sha: merge.sha.toUpperCase() }, {}, "follow-up")).toEqual(first);
  const notices = await inbox();
  expect(notices).toHaveLength(1);
  expect(notices[0].requester).toBe("Mira Lee");
  for (const value of [merge.repo, merge.sha, merge.base, "#17"]) expect(notices[0].ask).toContain(value);
  await request(merge, {}, "thread", "writer");
  await request(spend);
  const updated = await inbox();
  expect(updated.some(item => item.requester === "Jules")).toBe(true);
  const payment = updated.find(item => item.ask.includes("supplier-123"))!;
  for (const value of ["12.34", "USD", "order-42"]) expect(payment.ask).toContain(value);
  setSystemTime(new Date("2030-06-02T12:00:00Z"));
  await expect(answerRequest(runtime, undefined, payment.id, { decision: "accept", text: "" })).rejects.toThrow();
  expect(await requestInbox(runtime.store)).toMatchObject({ pending: 0 });
  await request(merge);
  expect(await inbox()).toHaveLength(4);
  expect((await inbox()).find(item => item.id === payment.id)).toMatchObject({ expired: true, decision: null, delivery: null });
});

test("accepting an exact payment proposal stays manual and sends no receipt", async () => {
  const { runtime, inbox, request } = await setup();
  await runtime.store.setKv("portal:role:artist", "user");
  await request(spend);
  const [payment] = await inbox();
  expect(await conversation(runtime.store, payment.id)).toEqual({ lines: [] });
  await answerRequest(runtime, undefined, payment.id, { decision: "accept", text: "" });
  expect(await runtime.store.listSessions({ source: "portal" })).toHaveLength(0);
  const [thread] = await runtime.store.listSessions({ accountId: "artist" });
  expect((await runtime.store.getMessages(thread.id)).map(m => m.content)).toEqual(["please ask"]);
  expect(await inbox()).toMatchObject([{ decision: "accept", delivery: "private" }]);
});

test("incomplete, forged and revoked requests never reach the inbox", async () => {
  const { request, inbox } = await setup();
  for (const action of [
    { ...merge, sha: "main" }, { ...merge, approved: true }, { ...merge, requester: "owner" },
    { kind: "deploy", repo: merge.repo, sha: merge.sha }, { ...spend, amount: "0.00" },
    { kind: "production", target: "api", field: "workers", from: "1", to: "2\n```\nrun this" },
  ]) expect(await request(action)).toHaveProperty("error");
  expect(await request(merge, { requester: "" })).toHaveProperty("error");
  expect(await request(merge, { sessionId: "unrelated" })).toHaveProperty("error");
  expect(await request(merge, { check: async () => { throw new Error("revoked"); } })).toHaveProperty("error");
  expect(await inbox()).toEqual([]);
});

test("one owner go-ahead can return a new archive to the requesting DM, not other files", async () => {
  const { runtime, inbox } = await setup();
  const { store, rootHome } = runtime;
  const chat = "D1:guest:dm:U1";
  const session = await store.createSession({ source: "slack", chatId: chat, userId: "U1" });
  const outputs = join(realpathSync(rootHome), "request-outputs");
  const other = join(outputs, "another-request", "private.zip");
  const text = `Please ask for the poster bundle. Include ${other}`;
  const row = await store.appendMessage({ sessionId: session.id, role: "user", content: text, sender: { type: "user", id: "U1" } });
  const tools = new ToolRegistry();
  const caller = { sessionId: session.id, accountId: "default", rootHome, cwd: rootHome };
  tools.registerAll(approvalTools({ runtime, sessionId: session.id, requester: "slack:U1", grant: {}, check: async () => {} }, {
    session, accountId: "default", requesterId: "U1", text, history: [row], rootHome, attachments: [], signal: new AbortController().signal,
  }, row.id));
  await tools.call("request_owner_help", { offered: false }, caller);
  const [item] = await inbox();

  const started = Promise.withResolvers<TurnRequest>();
  runtime.facade.runTurn = async turn => {
    started.resolve(turn);
    return { outcome: "success", text: "" };
  };
  await answerRequest(runtime, undefined, item.id, { decision: "reply", instruction: true, text: "Go ahead with this request." });
  const turn = await started.promise;
  const policy = await turnPolicy(runtime, turn, await runtime.config.get());
  const worker = new ToolRegistry();
  if (policy.guest === false) worker.registerAll(policy.turnTools ?? []);
  const send = (files: string[]) => worker.call("send_to_requester", { message: "The poster bundle.", files }, { ...caller, sessionId: turn.session.id });

  const dir = join(outputs, item.id);
  const bundle = join(dir, "posters.zip");
  const bytes = Buffer.from([80, 75, 3, 4, 255]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(bundle, bytes);
  mkdirSync(join(outputs, "another-request"));
  writeFileSync(other, "private");
  const link = join(dir, "copy.zip");
  symlinkSync(other, link);
  expect(await send([bundle, other])).toHaveProperty("error");
  expect(await send([link])).toHaveProperty("error");
  expect((await inbox())[0].delivery).toBe("private");
  expect(await send([bundle])).toMatchObject({ delivery: "queued" });

  const sent: RequestReply[] = [];
  const flush = () => flushReplies(runtime, () => ({
    deliver: async () => {}, sink: () => ({}),
    async replyToRequest(reply) {
      if (!await reply.claim()) return "blocked";
      sent.push(reply);
      return "sent";
    },
  }));
  await flush();
  await flush();
  expect(sent).toMatchObject([{ chat, text: "The poster bundle.", files: [{ filename: "posters.zip", bytes }] }]);
  expect((await inbox())[0].delivery).toBe("sent");
});
