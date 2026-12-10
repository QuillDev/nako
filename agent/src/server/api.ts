/**
 * The local HTTP control API. Every route but /api/health needs `Authorization: Bearer <token>`
 * when a token is set. Clients use Eden: `treaty<App>(origin, { parseDate: false })`.
 */
import { timingSafeEqual } from "node:crypto";
import { Elysia } from "elysia";
import { z } from "zod";
import type { NakoRuntime } from "../runtime.ts";

export const API_VERSION = "0.1.0";

export type ApiStatusSources = {
  portal?: () => boolean;
  discord?: () => boolean;
  slack?: () => boolean;
  cronJobs?: () => number;
};

export type ApiOptions = {
  token?: string | null;
  status?: ApiStatusSources;
  /** Answers a module's webhook, which checks its own signature instead of the token. */
  webhook?: (module: string, path: string, request: Request) => Promise<Response>;
};

const SessionsQuery = z.object({
  source: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
  archived: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const SecretsQuery = z.object({
  profile: z.string().min(1).optional(),
});

function sameToken(given: string | null, expected: string): boolean {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApi(runtime: NakoRuntime, options: ApiOptions = {}) {
  const token = options.token ?? null;
  const live = options.status ?? {};
  const profileOrDefault = (profile: string | undefined) => {
    const name = profile ?? runtime.profile;
    if (!runtime.profiles().includes(name)) throw new Error(`There is no profile named "${name}"`);
    return name;
  };

  return new Elysia()
    .onError(({ code, error, status }) => {
      if (code === "VALIDATION") return status(400, { error: "Invalid request" });
      if (code === "NOT_FOUND") return status(404, { error: "Not found" });
      return status(400, { error: error instanceof Error ? error.message : "Request failed" });
    })
    .get("/api/health", () => ({ ok: true as const }))
    .post("/modules/:module/*", ({ params, request }) => options.webhook?.(params.module, params["*"], request) ?? new Response("Not found", { status: 404 }), { parse: "none" })
    .onBeforeHandle(({ request, status }) => {
      if (token && !sameToken(request.headers.get("authorization"), token)) {
        return status(401, { error: "Unauthorized" });
      }
    })
    .get("/api/status", () => ({
      version: API_VERSION,
      profile: runtime.profile,
      profiles: runtime.profiles(),
      database: runtime.database.kind,
      transports: {
        portal: live.portal?.() ?? false,
        discord: live.discord?.() ?? false,
        slack: live.slack?.() ?? false,
      },
      cronJobs: live.cronJobs?.() ?? 0,
    }))
    .get(
      "/api/sessions",
      async ({ query }) => {
        const rows = await runtime.store.listSessions({
          source: query.source,
          profileName: profileOrDefault(query.profile),
          archived: query.archived === "true" ? true : undefined,
          includeArchived: false,
          limit: query.limit,
        });
        return rows.map((r) => ({
          id: r.id,
          source: r.source,
          chatId: r.chat_id,
          title: r.title,
          profile: r.profile_name ?? "default",
          startedAt: r.started_at,
          lastActiveAt: r.last_activity_at,
          messageCount: r.message_count,
          archived: r.archived !== 0,
          pinned: r.pinned !== 0,
        }));
      },
      { query: SessionsQuery },
    )
    .get("/api/profiles", () => ({ profile: runtime.profile, profiles: runtime.profiles() }))
    .get(
      "/api/secrets",
      ({ query }) =>
        runtime.vault(profileOrDefault(query.profile)).list().map((s) => ({
          name: s.name,
          note: s.note,
          origin: s.origin,
          createdAt: s.created_at,
          updatedAt: s.updated_at,
        })),
      { query: SecretsQuery },
    );
}

export type App = ReturnType<typeof createApi>;
