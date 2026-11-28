import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isContentResult } from "../tools/registry.ts";
import { toolFailure } from "../tools/failure.ts";
import type { AgentToolHost } from "./types.ts";

export type AgyToolTurn = { host?: AgentToolHost; signal: AbortSignal };

/**
 * Each ACP process gets a private MCP server. A process outlives one turn, so every request is
 * answered by the turn running at that moment; between turns nothing runs.
 */
export function serveAgyTools(currentTurn: () => AgyToolTurn | undefined) {
  const token = randomBytes(32).toString("hex");
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const turn = currentTurn();
      if (request.headers.get("authorization") !== `Bearer ${token}` || !turn?.host || turn.signal.aborted)
        return new Response(null, { status: 403 });
      const { host, signal } = turn;
      if (request.method === "GET") return Response.json({ tools: host.tools });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { name, arguments: args } = await request.json();
      if (!host.tools.some((tool) => tool.name === name))
        return Response.json({ isError: true, content: [{ type: "text", text: "Tool unavailable for this turn" }] });
      const value = await host.execute(name, args ?? {}, signal);
      const content = isContentResult(value)
        ? value.content.map((p) => (p.type === "text" ? p : { type: "image", mimeType: p.mimeType, data: p.base64 }))
        : [{ type: "text", text: typeof value === "string" ? value : (JSON.stringify(value) ?? "") }];
      return Response.json({ content, isError: toolFailure(name, value) !== null });
    },
  });
  return {
    config: {
      name: "nako",
      command: process.execPath,
      args: [fileURLToPath(new URL("./agy-mcp-stdio.ts", import.meta.url))],
      env: [
        { name: "NAKO_TOOL_ENDPOINT", value: listener.url.href },
        { name: "NAKO_TOOL_TOKEN", value: token },
      ],
    },
    close: () => listener.stop(true),
  };
}
