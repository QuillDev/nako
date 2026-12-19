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
export async function financeMember(connection: McpConnection, email: string, signal: AbortSignal) {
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
