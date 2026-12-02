/**
 * Settings > MCP servers, answering as server.py does. These routes only ask the agent: the list,
 * the catalog, a server's test and where a server's sign-in page sends the browser back. The MCP
 * writes stay on Python, because after each one its hub tells every open tab to reread the list.
 */
import type { AgentCall } from "../agent-link.ts";
import { json, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

const CALLBACK_PAGES: Record<string, [string, string, number]> = {
  ok: ["Signed in", "You can close this tab and go back to Nako.", 200],
  failed: ["Sign-in didn't finish", "The server said no. Go back to Nako and try again.", 400],
  rejected: ["Sign-in already used", "This link was already used. Go back to Nako and try again.", 409],
  expired: ["Sign-in expired", "Go back to Nako and start it again.", 404],
};

/** `MCP_CALLBACK_PAGES.get(outcome, ...)`: an answer that isn't hashable (a list, an object) is a TypeError, a 500. */
function page(outcome: unknown) {
  if (typeof outcome === "object" && outcome !== null) throw new TypeError("unhashable outcome");
  return (typeof outcome === "string" && Object.hasOwn(CALLBACK_PAGES, outcome) ? CALLBACK_PAGES[outcome] : CALLBACK_PAGES.expired)!;
}

export function mcpRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  return {
    "GET /api/mcp": async (request) => {
      signedIn(request);
      const listed = await call("mcp_servers");
      if (listed === null) return json({ error: "This Hermes can't run MCP servers" }, 404);
      return json(listed);
    },
    "GET /api/mcp/catalog": async (request) => {
      signedIn(request);
      return json(await call("mcp_catalog"));
    },
    "POST /api/mcp/servers/{name}/test": async (request, params) => {
      signedIn(request);
      return json(await call("mcp_test", params.name));
    },
    // The provider sends the browser here from another site, so no login cookie comes with it:
    // the flow's own one-time state is the check, and the agent makes it.
    "GET /api/mcp/oauth/callback/{name}": async (request, params) => {
      const query = new URL(request.url).searchParams;
      const outcome = await call("mcp_oauth_callback", params.name, ...["code", "state", "error", "iss"].map((key) => query.get(key)));
      const [title, line, status] = page(outcome);
      const html = `<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>${title}</title><body style='font:15px system-ui;margin:3rem auto;max-width:28rem;padding:0 1rem'><h1 style='font-size:20px'>${title}</h1><p>${line}</p>`;
      return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  };
}
