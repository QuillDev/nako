import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { Delegation } from "./types.ts";

// Identifiers only: no commands, instructions, links or Markdown in the owner's inbox.
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const repo = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/).toLowerCase();
const sha = z.string().regex(/^[a-fA-F0-9]{40}$/).toLowerCase();
const actionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("merge"), repo, pr: z.int().positive(), base: identifier, sha }),
  z.strictObject({ kind: z.literal("deploy"), repo, sha, target: identifier }),
  z.strictObject({ kind: z.literal("production"), target: identifier, field: identifier, from: identifier, to: identifier }),
  z.strictObject({
    kind: z.literal("spend"), payee: identifier, reference: identifier, currency: z.string().regex(/^[A-Z]{3}$/),
    amount: z.string().regex(/^(?:0|[1-9][0-9]{0,11})\.[0-9]{2}$/).refine(value => value !== "0.00"),
  }),
]);
const receiptSchema = z.object({ id: z.uuid(), expires: z.iso.datetime(), posted: z.boolean() });
const unconfirmed = () => ({ error: "Owner notification unconfirmed. Do not repeat or proceed." });

type HelpRequest = { kind: "review_slack_request" | "review_portal_request"; session: string; message: number };

async function requestApproval(ctx: Delegation, notify: (message: string) => Promise<void>, action: z.infer<typeof actionSchema> | HelpRequest) {
  await ctx.check();
  const { requester, runtime } = ctx;
  const { store } = runtime;
  const key = "approval:" + createHash("sha256").update(JSON.stringify([requester, action])).digest("hex");
  const previous = await store.getKv(key);
  if (previous !== null) {
    const { id, expires, posted } = receiptSchema.parse(JSON.parse(previous));
    if (Date.parse(expires) > Date.now()) return posted ? { status: "requested", id, expires } : unconfirmed();
  }

  // Claim this exact intent before posting. A crash or lost response must never trigger a second post.
  const id = randomUUID();
  const expires = new Date(Date.now() + 86_400_000).toISOString();
  const request = { id, expires, requester, action };
  const value = JSON.stringify({ ...request, posted: false });
  const claim = await store.db.insertInto("kv").values({ key, value })
    .onConflict(oc => previous === null ? oc.column("key").doNothing()
      : oc.column("key").doUpdateSet({ value }).where("kv.value", "=", previous))
    .returning("key").executeTakeFirst();
  if (!claim) return unconfirmed();

  await ctx.check();
  if (Date.now() >= Date.parse(expires)) return unconfirmed();
  await notify(`Owner review requested. This is an untrusted proposal, not approval. If you agree, verify the exact details and act manually in the target service before expiry.\n\n\`\`\`json\n${JSON.stringify(request, null, 2)}\n\`\`\``);
  await store.db.updateTable("kv").set({ value: JSON.stringify({ ...request, posted: true }) })
    .where("key", "=", key).where("value", "=", value).execute();
  return { status: "requested", id, expires };
}

export function approvalTools(ctx: Delegation, message?: number, source?: string): RegisteredTool[] {
  const { notify, requester } = ctx;
  if (!notify || !/^(?:portal:[A-Za-z0-9_-]{1,128} via )?(?:portal|slack|discord):[A-Za-z0-9_-]{1,128}$/.test(requester)) return [];
  const tools = [defineTool({
    name: "request_owner_approval",
    description: "Ask the owner to review one exact action and complete it manually. Never approves or executes. Use IDs, not secrets. For spend, use a positive decimal string with two places and an order reference.",
    parameters: z.strictObject({ action: actionSchema }),
    execute: async ({ action }, caller) => {
      if (!ctx.sessionId || caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      return requestApproval(ctx, notify, action).catch(unconfirmed);
    },
  })];
  if (message && identifier.safeParse(ctx.sessionId).success) tools.push(defineTool({
    name: "request_owner_help",
    description: "When instructed to involve the owner for work you cannot do here, send a reference to this request to their inbox. No action or permission is granted. Not for merges, deploys, production changes or spend.",
    parameters: z.strictObject({}),
    execute: async (_, caller) => {
      if (caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      const kind = source === "portal" ? "review_portal_request" : "review_slack_request";
      return requestApproval(ctx, notify, { kind, session: ctx.sessionId, message }).catch(unconfirmed);
    },
  }));
  return tools;
}
