import { createHash } from "node:crypto";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { Delegation } from "./types.ts";

const media = {
  json: "application/vnd.github+json", diff: "application/vnd.github.diff",
  patch: "application/vnd.github.patch", raw: "application/vnd.github.raw+json",
};
const parameters = z.strictObject({
  path: z.string().startsWith("/").max(8192).describe("API path, e.g. /repos/OWNER/REPO/pulls/NUMBER"),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]).default("GET"),
  body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
  accept: z.enum(["json", "diff", "patch", "raw"]).default("json"),
});

const reconnect = "GitHub access unavailable. Ask the user to reconnect GitHub. Do not retry with another account.";
const failed = "GitHub request failed. Do not retry.";
const uncertain = "GitHub write already attempted or outcome unknown. Check GitHub before proceeding. Do not retry.";
const credential = /^(?:authorization|access_token|refresh_token|token|client_secret|secret|password|private_key|encoded_jit_config)$/i;

function target({ path, query, method, body }: z.infer<typeof parameters>) {
  if (path.startsWith("//") || /[\\#\p{Cc}]/u.test(path)) return;
  const url = new URL(path, "https://api.github.com");
  if (url.origin !== "https://api.github.com" || url.username || url.password) return;
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value));
  for (const key of url.searchParams.keys()) if (credential.test(key) || /^callback$/i.test(key)) return;
  url.searchParams.sort();
  // Never classify GraphQL by inspecting query text. Every operation goes through the write path.
  if (method === "GET" && (body !== undefined || /^\/+graphql(?:\/|$)/i.test(decodeURIComponent(url.pathname)))) return;
  return url;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const ambiguous = (status: number) => status >= 500 || status === 408;

// Claim a canonical request once per human event, even across gateways or credential rotation.
// GitHub has no general replay key. Leave lost receipts reserved for manual reconciliation.
async function reserve(ctx: Delegation, method: string, url: URL, body: unknown) {
  const { store } = ctx.runtime;
  const intent = JSON.stringify([ctx.requester, method, url.href, body], (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).toSorted().map(key => [key, value[key]]));
  });
  const hold = `github:write:${digest(intent)}`;
  const event = `${hold}:${digest(ctx.eventId ?? ctx.sessionId)}`;
  const claim = (key: string) => store.db.insertInto("kv").values({ key, value: "pending" })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!await claim(event) || !await claim(hold)) return;
  return async (status: number) => {
    await store.setKv(event, String(status));
    if (!ambiguous(status)) await store.deleteKv(hold);
  };
}

async function responseBody(response: Response, token: string, format: keyof typeof media): Promise<unknown> {
  if (!response.body) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 8 * 1024 * 1024) throw Error();
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  const clean = (s: string) => s.replaceAll(token, "[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_)[\w-]{12,}|([?&](?:token|access_token)=)[^&\s]+/gi, "$1[redacted]");
  if (!text) return null;
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("json") || (format === "raw" && type.includes("github.raw"))) return clean(text);
  // Even ordinary repository responses can contain signed download links. Never return headers.
  return JSON.parse(text, (key, value) => {
    if (clean(key) !== key) return;
    if (credential.test(key)) return "[redacted]";
    return typeof value === "string" ? clean(value) : value;
  });
}

async function result(response: Response, token: string, args: z.infer<typeof parameters>) {
  const { status } = response;
  if (!response.ok) {
    await response.body?.cancel();
    if (status === 401 || status === 403) return { error: reconnect, status };
    if (status === 404) return { status, error: "GitHub resource not found. If access was denied, reconnect GitHub." };
    return { status, error: args.method !== "GET" && ambiguous(status) ? uncertain : failed };
  }
  const body = await responseBody(response, token, args.accept);
  if (body && typeof body === "object" && "errors" in body && Array.isArray(body.errors) && body.errors.length) {
    return { status, error: "GitHub reported errors. Check for partial changes. If denied, reconnect GitHub. Do not retry." };
  }
  return { status, body };
}

export function workGithub(ctx: Delegation, authorize: () => Promise<string>, reject: (token: string) => Promise<void>): RegisteredTool {
  return defineTool({
    name: "github_api",
    description: "Call GitHub REST with the selected account. Use accept=diff for pull requests, raw for file contents, or POST /graphql for GraphQL (always treated as a write). Never supply credentials or retry uncertain writes.",
    parameters,
    execute: async (args, call) => {
      const { method, body, accept } = args;
      let failure = reconnect;
      try {
        const url = target(args);
        if (!url) return { error: "Use a GitHub API path without credentials and POST for GraphQL." };
        await ctx.check();
        call.signal?.throwIfAborted();
        const token = await authorize();
        if (!token) return { error: reconnect };
        const writing = method !== "GET";
        const finish = writing ? await reserve(ctx, method, url, body) : undefined;
        if (writing && !finish) return { error: uncertain };
        try {
          if (writing) await ctx.checkWrite?.();
          await ctx.check();
          call.signal?.throwIfAborted();
        } catch {
          await finish?.(0); // Nothing was sent.
          return { error: reconnect };
        }
        const timeout = AbortSignal.timeout(30_000);
        failure = writing ? uncertain : failed;
        const options: BunFetchRequestInit = {
          method, redirect: "error", proxy: false, verbose: false,
          signal: call.signal ? AbortSignal.any([call.signal, timeout]) : timeout,
          headers: { Authorization: `Bearer ${token}`, "User-Agent": "nako", Accept: media[accept], "Content-Type": "application/json" },
          body: JSON.stringify(body),
        };
        const response = await fetch(url, options);
        const { status } = response;
        if (status === 401) {
          failure = reconnect;
          await reject(token);
        }
        const reply = await result(response, token, args);
        await finish?.(status);
        if ("error" in reply) return reply;
        await ctx.check();
        call.signal?.throwIfAborted();
        return reply;
      } catch { return { error: failure }; }
    },
  });
}
