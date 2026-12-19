import { z } from "zod";
import type { McpConnection } from "../../../../agent/src/mcp/client.ts";

const active = z.object({ id: z.uuid(), status: z.string(), deletedAt: z.string().nullable() });
const department = active.extend({ name: z.string() });
const worker = active.extend({ departmentId: z.uuid() });
const detail = worker.extend({ department, aliases: z.array(z.object({
  value: z.string(), workerId: z.uuid(), deletedAt: z.string().nullable(), removedAt: z.string().nullable(),
})) });
const response = z.object({ status: z.literal(200), body: z.object({ success: z.literal(true), data: z.unknown(), pageInfo: z.unknown().optional() }) });
const complete = z.object({ hasNextPage: z.literal(false), total: z.int() });
const current = (row: z.infer<typeof active>) => row.status === "ACTIVE" && row.deletedAt === null;
const departments = ["Finance", "Financial Systems"];

// The ERP directory is read through the chat's selected connection. Never return names,
// aliases or partial results to the model. Share groups aren't departments.
function directory(connection: McpConnection, signal: AbortSignal) {
  async function read(path: string, query?: Record<string, string>) {
    const result = await connection.callTool("read", { path, query }, signal);
    return response.parse(typeof result === "string" ? JSON.parse(result) : result).body;
  }
  async function list<T>(path: string, schema: z.ZodType<T>, query: Record<string, string>) {
    const { data, pageInfo } = await read(path, query);
    const rows = z.array(schema).parse(data);
    if (complete.parse(pageInfo).total !== rows.length) throw Error();
    return rows;
  }
  return { read, list };
}

// A name narrows the search, never proves identity. Require the enabled ERP
// user's exact address on the same active, HR-synced worker.
export async function employeeEmail(connection: McpConnection, recipient: string, signal: AbortSignal) {
  const { read, list } = directory(connection, signal);
  const users = z.array(z.object({ name: z.string(), email: z.string() })).parse((await read("/erp-users")).data);
  const byEmail = recipient.includes("@");
  const matches = users.filter(u => (byEmail ? u.email : u.name).toLowerCase() === recipient.toLowerCase());
  if (matches.length !== 1) throw Error();
  const { name, email } = matches[0];
  const address = z.email().parse(email.toLowerCase());
  if (users.filter(u => u.email.toLowerCase() === address).length !== 1) throw Error();
  const synced = active.extend({ ripplingId: z.string().min(1), fullName: z.literal(name) });
  const rows = await list("/workers", synced, { "fullName[eq]": name, "status[eq]": "ACTIVE" });
  if (rows.length !== 1 || !current(rows[0])) throw Error();
  const row = rows[0];
  const alias = detail.shape.aliases.element.extend({ source: z.string() });
  const person = synced.extend({ aliases: z.array(alias) }).parse((await read(`/workers/${row.id}`)).data);
  if (!current(person) || person.id !== row.id || person.ripplingId !== row.ripplingId || !person.aliases.some(a =>
    a.source === "RIPPLING" && a.workerId === row.id && a.deletedAt === null && a.removedAt === null && a.value.toLowerCase() === address)) throw Error();
  return address;
}

export async function financeMember(connection: McpConnection, email: string, signal: AbortSignal) {
  const { read, list } = directory(connection, signal);
  const users = z.array(z.object({ email: z.string().nullable() })).parse((await read("/erp-users")).data);
  if (users.filter(u => u.email?.toLowerCase() === email).length !== 1) return false;
  const teams = (await list("/departments", department, { "name[in]": departments.join(",") }))
    .filter(d => current(d) && departments.includes(d.name));
  if (!teams.length || new Set(teams.map(t => t.name)).size !== teams.length) return false;
  const rows = await list("/workers", worker, { "departmentId[in]": teams.map(t => t.id).join(","), "status[eq]": "ACTIVE" });
  const matches = await Promise.all(rows.filter(current).map(async row => {
    const person = detail.parse((await read(`/workers/${row.id}`)).data);
    return person.id === row.id && current(person) && person.departmentId === row.departmentId && current(person.department) &&
      teams.some(t => t.id === person.departmentId && t.id === person.department.id && t.name === person.department.name) &&
      person.aliases.some(a => a.workerId === person.id && !a.deletedAt && !a.removedAt && a.value.toLowerCase() === email);
  }));
  return matches.filter(Boolean).length === 1;
}
