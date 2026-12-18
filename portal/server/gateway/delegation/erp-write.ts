import { createHash } from "node:crypto";
import { z } from "zod";
import type { Delegation } from "./types.ts";

const pending = z.object({
  status: z.literal(202),
  body: z.object({ success: z.literal(true), data: z.object({ approvalId: z.uuid(), status: z.literal("PENDING") }) }),
});
const saved = z.object({
  status: z.literal([200, 201]),
  body: z.object({ success: z.literal(true), data: z.unknown().nonoptional() }),
});
const writeReceipt = z.discriminatedUnion("status", [pending, saved]);
const uncertain = { error: "ERP outcome uncertain. Reconcile records and approvals; do not retry." };

// Match the listener's wire request, not the tool alias, caller or chat. Object order
// and fresh transport IDs don't change the intent. Array order and amounts do.
function deliveryKey(origin: string, { method, path, query, body }: Record<string, unknown>) {
  // Share the simple expense tool's existing cross-chat reservation.
  if (method === "POST" && path === "/payable-invoices") {
    const invoice = z.object({ reference: z.string().trim().min(1) }).safeParse(body);
    if (invoice.success) return `erp:invoice:${invoice.data.reference.toUpperCase()}`;
  }
  const params = Object.fromEntries(Object.entries(query ?? {}).map(([key, value]) => [key, String(value)]));
  const request = JSON.stringify([origin, method, path, params, body], (key, value) => {
    if (key === "operationId" || key === "idempotencyKey") return;
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).toSorted().map(k => [k, value[k]]));
  });
  return `erp:write:${createHash("sha256").update(request).digest("hex")}`;
}

// A claim is never released or replayed. The server is not idempotent, so a
// crash between the insert and the receipt always requires reconciliation.
export async function deliverErpWrite(ctx: Delegation, origin: string, args: Record<string, unknown>, send: () => Promise<unknown>) {
  const { store } = ctx.runtime;
  const key = deliveryKey(origin, args);
  const intent = { requester: ctx.requester, session: ctx.sessionId, origin, args };
  await (ctx.checkWrite ?? ctx.check)();
  const claimed = await store.db.insertInto("kv").values({ key, value: JSON.stringify(intent) })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claimed) return uncertain;
  try {
    const result = await send();
    if (typeof result !== "string") return uncertain;
    const receipt = writeReceipt.parse(JSON.parse(result));
    const approvalId = receipt.status === 202 ? receipt.body.data.approvalId : undefined;
    await store.setKv(key, JSON.stringify({ ...intent, status: receipt.status, approvalId }));
    return result;
  } catch { return uncertain; }
}
