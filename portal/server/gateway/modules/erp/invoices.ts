import { z } from "zod";
import { DEFAULT_ERP_API_URL, defineTool, type Delegation, type FetchLike, type RegisteredTool } from "../api.ts";

const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,79}$/);
const text = z.string().trim().min(1).max(240).regex(/^[A-Za-z0-9 .,()&+'/-]+$/);
const item = z.strictObject({
  name: text, type: z.enum(["OVERHEAD", "SOFTWARE", "LOGISTICS", "UTILITIES", "PROFESSIONAL_SERVICES"]),
  quantity: z.int().positive(), amount: z.int().positive().describe("Unit price in cents"),
});
const submission = z.strictObject({
  reference, legalEntityId: z.uuid(), departmentId: z.uuid(), description: text, postedAt: z.iso.datetime().max(30),
  items: z.array(item).min(1).max(50), totalCents: z.int().positive(),
}).refine(({ items, totalCents }) => items.reduce((sum, line) => sum + line.quantity * line.amount, 0) === totalCents,
  "Invoice total must equal the sum of quantities times unit prices");
const summary = z.object({
  reference: z.string(), status: z.enum(["NEEDS_APPROVAL", "UNPAID", "PAYMENT_SENT", "PAID", "CANCELLED"]), total: z.int(),
});
const empty = z.object({ data: z.array(z.unknown()).length(0), pageInfo: z.object({ total: z.literal(0), hasNextPage: z.literal(false) }) });
const receipt = z.object({ data: z.object({ approvalId: z.uuid(), status: z.literal("PENDING") }) });
const held = z.object({ data: z.object({
  id: z.uuid(), type: z.enum(["PAYABLE_INVOICE", "PAYABLE_INVOICE_DEPARTMENT"]), status: z.literal("PENDING"),
  requestedByMe: z.literal(true), requestedByType: z.enum(["application", "agent"]),
  invoice: z.object({ reference, description: text, postedAt: z.iso.datetime(), total: z.int(), items: z.array(item.strip()).max(50) }),
}) });

export function invoiceTools(scope: Delegation, origin: string, fetch: FetchLike): RegisteredTool[] {
  async function request(path: string, body?: string) {
    if (body) await scope.checkWrite?.();
    await scope.check();
    const response = await fetch(origin + path, {
      signal: AbortSignal.timeout(15_000),
      ...(body ? { method: "POST", body, headers: { "Content-Type": "application/json" } } : {}),
    });
    if (response.status !== (body ? 202 : 200)) throw new Error();
    const result = await response.json();
    await scope.check();
    if (result?.success !== true) throw new Error();
    return result;
  }

  const tools: RegisteredTool[] = [];
  if (scope.grant.erp?.includes("invoice_read")) tools.push(defineTool({
    name: "erp_find_invoice",
    description: "Find payable invoice status and total (cents) by exact invoice reference.",
    parameters: z.strictObject({ reference }),
    async execute(args, ctx) {
      if (scope.sessionId !== ctx.sessionId) throw new Error("Wrong chat");
      try {
        const result = await request(`/payable-invoices?${new URLSearchParams({ filters: `reference[eq]="${args.reference}"`, limit: "25" })}`);
        return z.array(summary).max(25).parse(result.data).filter(row => row.reference === args.reference);
      } catch {
        return { error: "ERP lookup unavailable" };
      }
    },
  }));
  if (scope.grant.erp?.includes("invoice_submit")) tools.push(defineTool({
    name: "erp_submit_invoice",
    description: "Submit a simple expense invoice for approval only. Use only sourced inputs, including vendor and department UUIDs, UTC posting date and invoice total in cents. Report the pending link, header, lines and assumptions. A different authorized reviewer decides.",
    parameters: submission,
    async execute(args, ctx) {
      if (scope.sessionId !== ctx.sessionId) throw new Error("Wrong chat");
      try {
        const { totalCents, ...invoice } = submission.parse(args);
        const filters = `reference[contains]="${invoice.reference}"`;
        const tableFilters = JSON.stringify([
          // A team submission must check both the department and finance queues.
          ...scope.teamWorkspace ? [] : [{ column: "kind", operator: "equals", values: ["PAYABLE_INVOICE"] }],
          { column: "request", operator: "contains", values: [invoice.reference] },
        ]);
        const invoices = await request(`/payable-invoices?${new URLSearchParams({ filters, limit: "1" })}`);
        const queue = await request(`/erp-approvals?${new URLSearchParams({ tableFilters, limit: "1" })}`);
        if (!empty.safeParse(invoices).success || !empty.safeParse(queue).success) return { error: "Cannot rule out a duplicate invoice" };

        // ERP has no create idempotency key. Reserve across chats and processes before dispatch; never replay an uncertain write.
        const key = `erp:invoice:${invoice.reference.toUpperCase()}`;
        await scope.checkWrite?.();
        const body = scope.teamWorkspace ? { ...invoice, requestDepartmentApproval: true } : invoice;
        const intent = { requester: scope.requester, session: scope.sessionId, origin, invoice: body };
        const store = scope.runtime.store;
        const claimed = await store.db.insertInto("kv").values({ key, value: JSON.stringify(intent) })
          .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
        if (!claimed) return { error: "Already attempted. Check ERP before proceeding." };

        // The create route unconditionally holds the ERP app's request. Never accept edits, decisions or caller paths.
        const { approvalId, status } = receipt.parse(await request("/payable-invoices", JSON.stringify(body))).data;
        const { id, type, invoice: saved } = held.parse(await request(`/erp-approvals/${approvalId}?entries=false`)).data;
        if ((!scope.teamWorkspace && type !== "PAYABLE_INVOICE") || id !== approvalId || saved.reference !== invoice.reference || saved.total !== totalCents ||
            saved.description !== invoice.description || Date.parse(saved.postedAt) !== Date.parse(invoice.postedAt) ||
            JSON.stringify(saved.items) !== JSON.stringify(invoice.items)) throw new Error();
        await store.setKv(key, JSON.stringify({ ...intent, approvalId }));
        const path = scope.teamWorkspace ? `/approvals?modal=approval&modalId=${approvalId}` : `/approvals/${approvalId}`;
        const url = origin === DEFAULT_ERP_API_URL ? `https://erp.fragile.co${path}` : path;
        return { status, approvalId, url, totalCents };
      } catch {
        return { error: "ERP submission unconfirmed. Check ERP; do not retry." };
      }
    },
  }));
  return tools;
}
