import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { approvalTools } from "../delegation/approval.ts";
import type { Delegation } from "../delegation/types.ts";
import { NakoRuntime } from "../runtime.ts";
import { PortalLink } from "../transports/portal-link.ts";

const merge = { kind: "merge", repo: "example/app", pr: 17, base: "main", sha: "a".repeat(40) };
const spend = { kind: "spend", payee: "supplier-123", amount: "12.34", currency: "USD", reference: "order-42" };
const receipt = z.object({ id: z.uuid(), status: z.literal("requested"), expires: z.iso.datetime() });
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
  const portal = new PortalLink(runtime);
  const home = await runtime.ensureChat("portal", "inbox");
  const inbox = async () => (await runtime.store.getMessages(home.id)).map(row => row.content);
  const notify = async (message: string) => { await portal.post("inbox", message); };
  function request(action: unknown, overrides: Partial<Delegation> = {}, sessionId = "thread") {
    const registry = new ToolRegistry();
    registry.registerAll(approvalTools({ runtime, sessionId, requester: "slack:UONE", grant: {}, check: async () => {}, notify, ...overrides }));
    return registry.call("request_owner_approval", { action }, { sessionId, accountId: "default", rootHome, cwd: rootHome });
  }
  return { inbox, request, notify };
}

test("the owner gets one exact, attributed request per action and requester until expiration", async () => {
  const { request, inbox } = await setup();
  setSystemTime(new Date("2030-06-01T12:00:00Z"));
  await Promise.all([request(merge), request(merge)]);
  const first = receipt.parse(await request(merge));
  expect(first.expires).toBe("2030-06-02T12:00:00.000Z");
  expect(await request({ ...merge, repo: "Example/App", sha: merge.sha.toUpperCase() }, {}, "follow-up")).toEqual(first);
  const notices = await inbox();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain(first.id);
  expect(notices[0]).toContain("slack:UONE");
  expect(notices[0]).toContain("2030-06-02T12:00:00.000Z");
  for (const value of [merge.kind, merge.repo, merge.sha, merge.base]) expect(notices[0]).toContain(value);
  expect(notices[0]).toMatch(/\b17\b/);
  await request(merge, { requester: "discord:123" });
  await request({ ...merge, sha: "b".repeat(40) });
  const updated = await inbox();
  expect(updated[1]).toContain("discord:123");
  expect(updated[2]).toContain("b".repeat(40));
  setSystemTime(new Date("2030-06-02T12:01:00Z"));
  expect(receipt.parse(await request(merge)).id).not.toBe(first.id);
  expect(await inbox()).toHaveLength(4);
});

test("an interrupted delivery cannot post twice or expose the owner's error", async () => {
  const { request, inbox, notify } = await setup();
  const failed = await request(spend, { notify: async text => {
    await notify(text);
    await request(spend);
    throw new Error("private connection details");
  } });
  expect(JSON.stringify(failed)).not.toContain("private connection details");
  expect(failed).toEqual({ error: expect.stringContaining("unconfirmed") });
  expect(await request(spend)).toEqual(failed);
  const notices = await inbox();
  expect(notices).toHaveLength(1);
  for (const value of Object.values(spend)) expect(notices[0]).toContain(value);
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
