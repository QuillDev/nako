import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { erp } from "../modules/erp/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { NakoRuntime } from "../runtime.ts";

const invoice = {
  legalEntityId: crypto.randomUUID(), departmentId: crypto.randomUUID(), reference: "INV-123",
  description: "Office supplies", postedAt: "2026-10-10T00:00:00.000Z",
  items: [{ name: "Pens", type: "OVERHEAD", quantity: 3, amount: 140 }],
};
const input = { ...invoice, totalCents: 420 };
const approvalId = crypto.randomUUID();
const cleanup: (() => unknown)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const list = (data: unknown[]) => Response.json({ success: true, data, pageInfo: { total: data.length, hasNextPage: false } });

async function world() {
  const rootHome = mkdtempSync(join(tmpdir(), "erp-"));
  cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }));
  ensureRootDirs(rootHome);
  const state = {
    invoices: [] as unknown[], pending: [] as unknown[], writes: [] as unknown[],
    department: false, readOnly: false, submitted: invoice, status: 202, revoked: false, revokeAfterLookup: false, requestedByMe: true,
  };
  const token = `test.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url")}.app`;
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/auth/token/application" && (await req.json()).clientSecret === "test-key") {
      return Response.json({ data: { token } });
    }
    if (req.headers.get("authorization") !== `Bearer ${token}` || req.headers.has("cookie")) return new Response(null, { status: 401 });
    if (req.method !== "GET") {
      const body = await req.json();
      state.writes.push({ method: req.method, pathname, body });
      state.submitted = body;
      return Response.json({ success: true, data: { approvalId, status: "PENDING" } }, { status: state.status });
    }
    if (pathname === "/payable-invoices") return list(state.invoices);
    if (pathname === "/erp-approvals") {
      if (state.revokeAfterLookup) state.revoked = true;
      const filters = JSON.parse(new URL(req.url).searchParams.get("tableFilters") ?? "[]");
      const kind = filters.find((filter: { column: string }) => filter.column === "kind");
      return list(state.department && kind && !kind.values.includes("PAYABLE_INVOICE_DEPARTMENT") ? [] : state.pending);
    }
    if (pathname === `/erp-approvals/${approvalId}`) return Response.json({ success: true, data: {
      id: approvalId, type: state.department ? "PAYABLE_INVOICE_DEPARTMENT" : "PAYABLE_INVOICE", status: "PENDING", requestedByMe: state.requestedByMe, requestedByType: "application",
      invoice: { ...state.submitted, total: 420 }, requestedBy: "private", amount: 420,
    } });
    return new Response(null, { status: 404 });
  } });
  cleanup.push(() => api.stop(true));
  async function connect() {
    const runtime = new NakoRuntime({ rootHome, database: await openDatabase(join(rootHome, "test.db")) });
    cleanup.push(() => runtime.close());
    runtime.vault().put("APP", "test-id");
    runtime.vault().put("KEY", "test-key");
    const host = new ModuleHost({
      runtime, modules: [erp], portal: async () => null, notify: async () => {}, post: async () => {}, judge: async () => null,
    });
    return (grants: string[], application = true, teamWorkspace = false) => {
      const sessionId = crypto.randomUUID();
      const scope = { runtime, teamWorkspace, checkWrite: async () => {
        if (state.readOnly) throw new Error("read only");
      }, requester: "portal:staff", sessionId, grant: { erp: grants }, check: async () => {
        if (state.revoked) throw new Error("revoked");
      } };
      const registry = new ToolRegistry();
      const settings = { api_url: api.url.origin, sync_enabled: false, ...(application ? { client_id: "APP", client_secret: "KEY" } : {}) };
      registry.registerAll(host.delegatedTools({
        modules: { erp: { enabled: true, settings } }, mcp_servers: { "whim-erp": { url: api.url.origin } },
      }, scope));
      return (name: string, args: unknown) => registry.call(name, args, { sessionId, accountId: "staff", rootHome, cwd: rootHome });
    };
  }
  return { state, tools: await connect(), connect };
}

test("invoice lookup only discloses matching summaries with a read grant and app login", async () => {
  const { state, tools } = await world();
  const summary = { reference: invoice.reference, status: "PAID", total: 420 };
  state.invoices.push({ ...summary, documents: ["private"] }, { ...summary, reference: "OTHER" });
  const read = tools(["invoice_read"]);
  const lookup = { reference: invoice.reference };
  expect(await read("erp_find_invoice", lookup)).toEqual([summary]);
  expect(await tools(["invoice_submit"])("erp_find_invoice", lookup)).toHaveProperty("error");
  expect(await tools(["invoice_read"], false)("erp_find_invoice", lookup)).toHaveProperty("error");
  state.invoices.length = 0;
  expect(await read("erp_submit_invoice", input)).toHaveProperty("error");
  state.revoked = true;
  expect(await read("erp_find_invoice", lookup)).toHaveProperty("error");
  expect(state.writes).toEqual([]);
});

test("a checked invoice goes only to the approval queue, once across concurrent submissions and a reopened database", async () => {
  const { state, tools, connect } = await world();
  const submit = () => tools(["invoice_submit"])("erp_submit_invoice", input);
  const results = await Promise.all([submit(), submit()]);
  expect(results).toContainEqual({ status: "PENDING", approvalId, url: `/approvals/${approvalId}`, totalCents: 420 });
  const reopen = await connect();
  expect(await reopen(["invoice_submit"])("erp_submit_invoice", input)).toHaveProperty("error");
  expect(state.writes).toEqual([{ method: "POST", pathname: "/payable-invoices", body: invoice }]);
});

test("invalid, duplicate and revoked requests never reach the approval queue", async () => {
  const { state, tools } = await world();
  const run = tools(["invoice_submit"]);
  const submit = (args = {}) => run("erp_submit_invoice", { ...input, ...args });
  for (const args of [{ path: "/erp-approvals/approve" }, { totalCents: 419 }, { items: [{ ...input.items[0], type: "DEVICES" }] }]) {
    expect(await submit(args)).toHaveProperty("error");
  }
  state.invoices.push(invoice);
  expect(await submit()).toHaveProperty("error");
  state.invoices.length = 0;
  state.pending.push({ title: "Invoice · INV-123" });
  expect(await submit()).toHaveProperty("error");
  state.pending.length = 0;
  state.revokeAfterLookup = true;
  expect(await submit()).toHaveProperty("error");
  expect(state.writes).toEqual([]);
});

test("an auth failure never replays a submission and a 202 for someone else's request isn't a receipt", async () => {
  const { state, tools } = await world();
  const run = tools(["invoice_submit"]);
  state.status = 401;
  expect(await run("erp_submit_invoice", { ...input, reference: "OTHER" })).toHaveProperty("error");
  state.status = 200;
  expect(await run("erp_submit_invoice", input)).toHaveProperty("error");
  state.status = 202;
  state.requestedByMe = false;
  const another = { ...input, reference: "ANOTHER" };
  expect(await run("erp_submit_invoice", another)).toHaveProperty("error");
  state.requestedByMe = true;
  expect(await run("erp_submit_invoice", another)).toHaveProperty("error");
  expect(state.writes).toHaveLength(3);
});

test("team submissions require live write access and never duplicate or bypass department review", async () => {
  const { state, tools } = await world();
  state.department = true;
  const submit = (application = true) => tools(["invoice_submit"], application, true)("erp_submit_invoice", input);
  expect(await submit(false)).toHaveProperty("error");
  state.pending.push({ title: "Invoice · INV-123" });
  expect(await submit()).toHaveProperty("error");
  state.pending.length = 0;
  state.readOnly = true;
  expect(await submit()).toHaveProperty("error");
  expect(state.writes).toEqual([]);
  state.readOnly = false;
  expect(await submit()).toMatchObject({ status: "PENDING", approvalId });
  expect(state.writes).toEqual([{ method: "POST", pathname: "/payable-invoices", body: { ...invoice, requestDepartmentApproval: true } }]);
});
