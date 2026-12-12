import { z } from "zod";
import { ACCESS_LISTS, type AccessList, type AccessStore } from "../../../../agent/src/db/access.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";

const LISTS = Object.keys(ACCESS_LISTS) as [AccessList, ...AccessList[]];

export function createAccessTools(deps: { access: AccessStore; sessions: SessionStore }): RegisteredTool[] {
  /** In Slack, coworkers with access get tools too, so only a Slack admin's latest message may change who gets in. */
  const allowed = async (sessionId: string, profile: string, platform?: string) => {
    if (platform !== "slack") return true;
    const last = (await deps.sessions.getMessages(sessionId, { activeOnly: true })).findLast((m) => m.role === "user" && m.sender_type === "user");
    return Boolean(last?.sender_id && (await deps.access.get(profile, "slack-admins")).includes(last.sender_id));
  };

  const manage = defineTool({
    name: "access_manage",
    description: `Show or change who may talk to Nako on Slack and Discord; a change applies to their next message. Lists: ${LISTS.map((l) => `${l} (${ACCESS_LISTS[l]})`).join("; ")}.`,
    parameters: z.object({
      action: z.enum(["list", "add", "remove"]),
      list: z.enum(LISTS).optional(),
      ids: z.array(z.string().min(1)).default([]),
    }),
    execute: async ({ action, list, ids }, ctx) => {
      if (action === "list") {
        return Object.fromEntries(await Promise.all(LISTS.map(async (l) => [l, await deps.access.get(ctx.profileName, l)] as const)));
      }
      if (!list || ids.length === 0) return { error: "add and remove need a list and at least one id" };
      if (!await allowed(ctx.sessionId, ctx.profileName, ctx.platform)) return { error: "only the owner can change who has access" };
      return { list, ids: await deps.access[action](ctx.profileName, list, ids) };
    },
  });
  return [manage];
}
