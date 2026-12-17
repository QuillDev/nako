import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import type { TurnRequest } from "../runtime.ts";
import { snapshot } from "./request-source.ts";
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

const day = 86_400_000;
const helpSchema = z.strictObject({
  kind: z.enum(["review_slack_request", "review_portal_request", "review_discord_request"]), session: identifier, message: z.int().positive(),
});
const legacy = receiptSchema.extend({ requester: z.string(), action: helpSchema });
type Action = z.infer<typeof actionSchema> | z.infer<typeof helpSchema>;

function receiptKey(requester: string, action: Action) {
  return "approval:" + createHash("sha256").update(JSON.stringify([requester, action])).digest("hex");
}

function proposal(a: Action) {
  switch (a.kind) {
    case "merge": return `Merge ${a.repo}#${a.pr} into ${a.base}\nCommit: ${a.sha}`;
    case "deploy": return `Deploy ${a.repo} to ${a.target}\nCommit: ${a.sha}`;
    case "production": return `Change ${a.target} in production\n${a.field}: ${a.from} → ${a.to}`;
    case "spend": return `Pay ${a.payee} ${a.currency} ${a.amount}\nReference: ${a.reference}`;
    default: return null;
  }
}

// Old exact proposals have no origin. Only an intact help receipt names a specific human message.
export async function importHelp(store: SessionStore) {
  for (const { key, value } of await store.kvWithPrefix("approval:")) {
    let raw: unknown;
    try { raw = JSON.parse(value); } catch { continue; }
    const parsed = legacy.safeParse(raw);
    if (!parsed.success) continue;
    const { requester, action, id, expires } = parsed.data;
    if (key !== receiptKey(requester, action)) continue;
    if (await store.db.selectFrom("owner_requests").select("id").where("id", "=", id).executeTakeFirst()) continue;
    const session = await store.getSession(action.session);
    if (!session || action.kind !== `review_${session.source}_request`) continue;
    const row = await snapshot(store, session, requester, action.message, null);
    if (!row) continue;
    await store.db.insertInto("owner_requests").values({ ...row, id, created: Date.parse(expires) / 1000 - day / 1000 })
      .onConflict(oc => oc.column("id").doNothing()).execute();
  }
}

async function requestApproval(ctx: Delegation, request: TurnRequest, action: Action, context?: string) {
  await ctx.check();
  const { requester, runtime: { store } } = ctx;
  const last = request.history.at(-1);
  if (!last || last.role !== "user" || last.sender_type !== "user" || last.sender_id !== request.requesterId ||
      last.session_id !== ctx.sessionId || request.session.id !== ctx.sessionId || request.session.user_id !== request.requesterId ||
      ("message" in action && last.id !== action.message)) return unconfirmed();
  const ask = proposal(action);
  const key = receiptKey(requester, action);
  const previous = await store.getKv(key);
  if (previous !== null) {
    const { expires, posted } = receiptSchema.parse(JSON.parse(previous));
    if (!ask || Date.parse(expires) > Date.now()) return !posted ? unconfirmed() :
      ask ? { status: "requested", expires } : { status: "requested" };
  }
  const row = await snapshot(store, request.session, requester, last.id, ask, request, { context, currentOnly: ctx.teamWorkspace });
  if (!row) return unconfirmed();
  await (ctx.checkWrite ?? ctx.check)();
  const id = randomUUID();
  const created = Date.now();
  const expires = new Date(created + day).toISOString();
  const value = JSON.stringify({ id, expires, requester, action, posted: true });
  return store.db.transaction().execute(async db => {
    const claim = await db.insertInto("kv").values({ key, value })
      .onConflict(oc => previous === null ? oc.column("key").doNothing()
        : oc.column("key").doUpdateSet({ value }).where("kv.value", "=", previous))
      .returning("key").executeTakeFirst();
    if (!claim) return unconfirmed();
    if (!ask && ctx.teamWorkspace && request.inputs?.length) {
      const files = request.inputs.map(file => ({ name: file.filename, data: Buffer.from(file.data).toString("base64") }));
      await db.insertInto("kv").values({ key: `request-inputs:${id}`, value: JSON.stringify(files) }).execute();
    }
    await db.insertInto("owner_requests").values({ ...row, id, created: created / 1000, expires: ask ? (created + day) / 1000 : null }).execute();
    return ask ? { status: "requested", expires } : { status: "requested" };
  });
}

const requesterPattern = /^(?:portal:[A-Za-z0-9_-]{1,128} via )?(?:portal|slack|discord):[A-Za-z0-9_-]{1,128}$/;

export async function draftHelp(ctx: Delegation, request: TurnRequest, message: number, context: string) {
  if (!requesterPattern.test(ctx.requester) || !identifier.safeParse(ctx.sessionId).success) return "i couldn’t verify the request.";
  const result = await requestApproval(ctx, request, { kind: "review_slack_request", session: ctx.sessionId, message }, context).catch(unconfirmed);
  return "status" in result ? "sent the request to the owner’s inbox with a link to this thread." : "i couldn’t confirm the owner got the request.";
}

export function approvalTools(ctx: Delegation, request: TurnRequest, message?: number): RegisteredTool[] {
  const { requester } = ctx;
  const { source } = request.session;
  if (!requesterPattern.test(requester)) return [];
  const tools = [defineTool({
    name: "request_owner_approval",
    description: "Ask the owner to review one exact action and complete it manually. Never approves or executes. Use IDs, not secrets. For spend, use a positive decimal string with two places and an order reference.",
    parameters: z.strictObject({ action: actionSchema }),
    execute: async ({ action }, caller) => {
      if (!ctx.sessionId || caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      return requestApproval(ctx, request, action).catch(unconfirmed);
    },
  })];
  if (message && identifier.safeParse(ctx.sessionId).success) tools.push(defineTool({
    name: "request_owner_help",
    description: ctx.teamWorkspace
      ? "Send the current request and its uploads for owner help when permission blocks the work. Don't share private files unrelated to the request. Do not wait for a second message. This grants no access. Use request_owner_approval for exact merges, deploys, production changes or spend instead."
      : "When instructed to involve the owner for work you cannot do here, send a reference to this request to their inbox. No action or permission is granted. Not for merges, deploys, production changes or spend.",
    parameters: z.strictObject({}),
    execute: async (_, caller) => {
      if (caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      const kind = source === "portal" ? "review_portal_request" : source === "discord" ? "review_discord_request" : "review_slack_request";
      return requestApproval(ctx, request, { kind, session: ctx.sessionId, message }).catch(unconfirmed);
    },
  }));
  return tools;
}
