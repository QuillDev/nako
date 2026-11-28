/**
 * Agent tools for linking GitHub PRs to Portal chats.
 * Talks to the portal server's loopback HTTP API (`<portalDir>/local-url` + `local-token`),
 * matching `prs_tools.py` in nako-portal.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PortalApiCall } from "./groups.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const PR_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
const PR_KEY_RE = /^([\w.-]+\/[\w.-]+)#(\d+)$/;

function makePortalCaller(portalDir: string): PortalApiCall {
  return async (method, path, body) => {
    const urlPath = join(portalDir, "local-url");
    const tokenPath = join(portalDir, "local-token");
    if (!existsSync(urlPath) || !existsSync(tokenPath)) {
      throw new Error(`Portal loopback API isn't configured (${urlPath} missing)`);
    }
    const base = readFileSync(urlPath, "utf8").trim().replace(/\/$/, "");
    const token = readFileSync(tokenPath, "utf8").trim();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Portal API ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as unknown) : { ok: true };
  };
}

function q(value: string): string {
  return encodeURIComponent(value);
}

function splitPr(value: string): { owner: string; repo: string; number: number } {
  const trimmed = value.trim();
  const match = PR_URL_RE.exec(trimmed) ?? PR_KEY_RE.exec(trimmed);
  if (!match) throw new Error("PR must be 'owner/repo#123' or a GitHub PR URL");
  const [owner, repo] = match[1]!.split("/", 2);
  return { owner: owner!, repo: repo!, number: Number(match[2]) };
}

export function createPrTools(deps: { portalDir: string; call?: PortalApiCall }): RegisteredTool[] {
  const call = deps.call ?? makePortalCaller(deps.portalDir);

  return [
    defineTool({
      name: "pr_attach",
      description:
        "Attach a GitHub pull request to a Portal chat so its header shows live CI, review, and stack status. Call right after opening or adopting a PR.",
      deferred: true,
      parameters: z.object({
        pr: z.string().min(1),
        session: z.string().optional(),
        title: z.string().optional(),
        branch: z.string().optional(),
        base: z.string().optional(),
        state: z.enum(["open", "merged", "closed"]).optional(),
      }),
      execute: async ({ session, ...body }, ctx) => {
        const sid = session || ctx.sessionId;
        if (!sid) throw new Error("Say which chat (session id)");
        return call("POST", `/sessions/${q(sid)}/prs`, body);
      },
    }),
    defineTool({
      name: "pr_detach",
      description: "Detach a GitHub pull request from a Portal chat.",
      deferred: true,
      parameters: z.object({
        pr: z.string().min(1),
        session: z.string().optional(),
      }),
      execute: async ({ pr, session }, ctx) => {
        const sid = session || ctx.sessionId;
        if (!sid) throw new Error("Say which chat (session id)");
        const { owner, repo, number } = splitPr(pr);
        return call("DELETE", `/sessions/${q(sid)}/prs/${q(owner)}/${q(repo)}/${number}`);
      },
    }),
    defineTool({
      name: "pr_list",
      description: "List GitHub pull requests explicitly attached to a Portal chat.",
      deferred: true,
      parameters: z.object({
        session: z.string().optional(),
      }),
      execute: async ({ session }, ctx) => {
        const sid = session || ctx.sessionId;
        if (!sid) throw new Error("Say which chat (session id)");
        return { session: sid, prs: await call("GET", `/sessions/${q(sid)}/prs`) };
      },
    }),
  ];
}
