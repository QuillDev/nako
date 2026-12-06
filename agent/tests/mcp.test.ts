import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import YAML from "yaml";
import { createAgentFacade } from "../src/agent/facade.ts";
import { ensureProfileDirs } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { NakoRuntime } from "../src/runtime.ts";
import { PortalLink } from "../src/transports/portal-link.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nako-mcp-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ctx = (profileHome: string) => ({ sessionId: "s1", profileName: "default", profileHome, cwd: profileHome });

/** A real MCP server process speaking stdio, built with the SDK. */
function writeStdioServer(dir: string): string {
  const mcp = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
  const stdio = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
  const zod = import.meta.resolve("zod");
  const path = join(dir, "server.mjs");
  writeFileSync(
    path,
    `import { McpServer } from ${JSON.stringify(mcp)};
import { StdioServerTransport } from ${JSON.stringify(stdio)};
import { z } from ${JSON.stringify(zod)};
const server = new McpServer({ name: "fixture", version: "1.2.3" });
server.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() } },
  async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }));
server.registerTool("greet-user", { description: "Greets someone by name", inputSchema: { name: z.string() } },
  async ({ name }) => ({ content: [{ type: "text", text: "hello " + name + " from " + process.env.GREETER }] }));
server.registerTool("explode", { description: "Always fails", inputSchema: {} },
  async () => ({ isError: true, content: [{ type: "text", text: "kaboom" }] }));
await server.connect(new StdioServerTransport());
`,
  );
  return path;
}

describe("MCP stdio servers", () => {
  test("connects, registers deferred tools, calls them, and enable/disable persists to config.yaml", async () => {
    const home = tempDir();
    const script = writeStdioServer(home);
    writeFileSync(join(home, "config.yaml"), "# my config\nmcp_servers:\n  local:\n    command: placeholder\n");
    const registry = new ToolRegistry();
    const manager = new McpManager({
      registry,
      profileHome: home,
      env: { GREETER: "nako" },
      servers: {
        local: { command: process.execPath, args: [script], env: { GREETER: "${GREETER}" }, disabled_tools: ["explode"] },
      },
    });
    cleanups.push(() => manager.shutdown());

    const [status] = await manager.startAll();
    expect(status).toMatchObject({ name: "local", transport: "stdio", state: "connected", tools: 2, server: { name: "fixture", version: "1.2.3" } });

    // Deferred: not sent with every request, but discoverable and callable through the meta-tools.
    const specNames = registry.specs().map((s) => s.name);
    expect(specNames).not.toContain("mcp__local__add");
    expect(specNames).toContain("tool_search");
    const found = (await registry.call("tool_search", { queries: ["greets someone"] }, ctx(home))) as {
      results: Array<{ tools: Array<{ name: string }> }>;
    };
    expect(found.results[0]!.tools.map((t) => t.name)).toEqual(["mcp__local__greet_user"]);
    const described = (await registry.call("tool_describe", { names: ["mcp__local__add"] }, ctx(home))) as {
      tools: Array<{ inputSchema: { required?: string[] } }>;
    };
    expect(described.tools[0]!.inputSchema.required?.toSorted()).toEqual(["a", "b"]);

    const called = (await registry.call(
      "tool_call",
      {
        calls: [
          { name: "mcp__local__add", arguments: { a: 2, b: 3 } },
          { name: "mcp__local__greet_user", arguments: { name: "quill" } },
        ],
      },
      ctx(home),
    )) as { results: unknown[] };
    expect(called.results).toEqual(["5", "hello quill from nako"]);
    expect(registry.has("mcp__local__explode")).toBe(false);
    expect(manager.tools("local").find((t) => t.name === "explode")?.enabled).toBe(false);

    const probe = await manager.test("local");
    expect(probe.ok).toBe(true);
    expect(probe.tools.toSorted()).toEqual(["add", "explode", "greet-user"]);

    const off = await manager.disable("local");
    expect(off).toMatchObject({ enabled: false, state: "disabled", tools: 0 });
    expect(registry.has("mcp__local__add")).toBe(false);
    const saved = readFileSync(join(home, "config.yaml"), "utf8");
    expect(saved).toContain("# my config");
    expect((YAML.parse(saved) as { mcp_servers: { local: { enabled: boolean; command: string } } }).mcp_servers.local).toEqual({
      command: "placeholder",
      enabled: false,
    });

    const on = await manager.enable("local");
    expect(on.state).toBe("connected");
    expect(await registry.call("mcp__local__add", { a: 40, b: 2 }, ctx(home))).toBe("42");
  }, 30_000);

  test("a server that cannot start reports the error and registers nothing", async () => {
    const home = tempDir();
    const registry = new ToolRegistry();
    const manager = new McpManager({
      registry,
      profileHome: home,
      servers: { broken: { command: process.execPath, args: ["-e", "console.error('missing api key'); process.exit(3)"], connect_timeout: 10 } },
    });
    cleanups.push(() => manager.shutdown());
    const [status] = await manager.startAll();
    expect(status!.state).toBe("error");
    expect(status!.error).toContain("missing api key");
    expect(registry.list()).toEqual([]);
  }, 30_000);
});

describe("MCP Streamable HTTP servers with OAuth", () => {
  test("refreshes an expired access token from mcp-tokens before connecting", async () => {
    const home = tempDir();
    const issued: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/token") {
          const form = new URLSearchParams(await req.text());
          if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== "refresh-1" || form.get("client_id") !== "client-abc") {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          issued.push("fresh-token");
          return Response.json({ access_token: "fresh-token", token_type: "Bearer", expires_in: 3600 });
        }
        if (url.pathname === "/mcp") {
          if (req.headers.get("authorization") !== "Bearer fresh-token") return new Response("unauthorized", { status: 401 });
          const mcp = new McpServer({ name: "remote", version: "0.0.1" });
          mcp.registerTool("whoami", { description: "Who the token belongs to", inputSchema: {} }, async () => ({
            content: [{ type: "text", text: "quill" }],
          }));
          const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
          await mcp.connect(transport);
          return transport.handleRequest(req);
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;

    const tokens = join(home, "mcp-tokens");
    mkdirSync(tokens, { recursive: true });
    writeFileSync(
      join(tokens, "remote.json"),
      JSON.stringify({ access_token: "stale-token", token_type: "Bearer", refresh_token: "refresh-1", expires_at: Date.now() / 1000 - 10 }),
    );
    writeFileSync(join(tokens, "remote.client.json"), JSON.stringify({ client_id: "client-abc", redirect_uris: ["http://127.0.0.1/cb"] }));
    writeFileSync(
      join(tokens, "remote.meta.json"),
      JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
      }),
    );

    const registry = new ToolRegistry();
    const manager = new McpManager({ registry, profileHome: home, servers: { remote: { url: `${origin}/mcp`, deferred: false } } });
    cleanups.push(() => manager.shutdown());

    const status = await manager.start("remote");
    expect(status).toMatchObject({ state: "connected", transport: "http", tools: 1 });
    expect(issued).toEqual(["fresh-token"]);
    const saved = JSON.parse(readFileSync(join(tokens, "remote.json"), "utf8")) as { access_token: string; refresh_token: string; expires_at: number };
    expect(saved.access_token).toBe("fresh-token");
    expect(saved.refresh_token).toBe("refresh-1");
    expect(saved.expires_at).toBeGreaterThan(Date.now() / 1000 + 3000);

    // deferred: false puts the tool straight into the model's tool list.
    expect(registry.specs().map((s) => s.name)).toContain("mcp__remote__whoami");
    expect(await registry.call("mcp__remote__whoami", {}, ctx(home))).toBe("quill");
  }, 30_000);
});

describe("MCP Streamable HTTP servers with a bearer header from .env", () => {
  test("a token renewed in .env is used on the next tool call, with no restart", async () => {
    const home = tempDir();
    let accepted = "token-1";
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (req.headers.get("authorization") !== `Bearer ${accepted}`) return new Response("unauthorized", { status: 401 });
        const mcp = new McpServer({ name: "erp", version: "0.0.1" });
        mcp.registerTool("whoami", { description: "Who the token belongs to", inputSchema: {} }, async () => ({
          content: [{ type: "text", text: `signed in with ${accepted}` }],
        }));
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      },
    });
    cleanups.push(() => server.stop(true));

    writeFileSync(join(home, ".env"), "ERP_TOKEN=token-1\n");
    const registry = new ToolRegistry();
    const manager = new McpManager({
      registry,
      profileHome: home,
      env: { ERP_TOKEN: "token-1" },
      servers: { erp: { url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: "Bearer ${ERP_TOKEN}" }, deferred: false } },
    });
    cleanups.push(() => manager.shutdown());
    expect(await manager.start("erp")).toMatchObject({ state: "connected", tools: 1 });
    expect(await registry.call("mcp__erp__whoami", {}, ctx(home))).toBe("signed in with token-1");

    // The old token stops working and a renewal job writes the new one into .env.
    accepted = "token-2";
    writeFileSync(join(home, ".env"), "ERP_TOKEN=token-2\n");
    expect(await registry.call("mcp__erp__whoami", {}, ctx(home))).toBe("signed in with token-2");
  }, 30_000);
});

/** An OAuth-protected MCP server that signs in through the browser, like the ERP. */
function oauthServer() {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const refreshed: string[] = [];
  let issued = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const origin = url.origin;
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register") {
        const body = (await req.json()) as { redirect_uris: string[] };
        return Response.json({ client_id: "nako-client", redirect_uris: body.redirect_uris }, { status: 201 });
      }
      if (url.pathname === "/authorize") {
        const code = `code-${codes.size + 1}`;
        codes.set(code, { challenge: url.searchParams.get("code_challenge")!, redirect: url.searchParams.get("redirect_uri")! });
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        return Response.redirect(back.toString(), 302);
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "refresh_token") refreshed.push(form.get("refresh_token")!);
        else {
          const pending = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          const challenge = new Bun.CryptoHasher("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
          if (!pending || pending.challenge !== challenge || pending.redirect !== form.get("redirect_uri")) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
        }
        issued += 1;
        return Response.json({ access_token: `session-${issued}`, token_type: "Bearer", expires_in: 3600, refresh_token: `session-${issued}` });
      }
      if (url.pathname === "/mcp") {
        if (!req.headers.get("authorization")?.startsWith("Bearer session-")) return new Response("unauthorized", { status: 401 });
        const mcp = new McpServer({ name: "erp", version: "0.0.1" });
        mcp.registerTool("whoami", { description: "Who is signed in", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "quill" }] }));
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, refreshed };
}

describe("MCP sign-in from the Portal", () => {
  test("a browser sign-in saves tokens, brings the server's tools back, and its link works once", async () => {
    const root = tempDir();
    ensureProfileDirs(root);
    const { origin } = oauthServer();
    writeFileSync(join(root, "config.yaml"), YAML.stringify({ mcp_servers: { erp: { url: `${origin}/mcp`, auth: "oauth", deferred: false } } }));
    const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), profile: "default" });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null });
    cleanups.push(() => runtime.close());
    const portal = new PortalLink(runtime).methods() as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const callback = "https://portal.example.test/api/mcp/oauth/callback/erp";

    const started = (await portal.mcp_start_signin!("erp", callback)) as { flow_id: string; status: string; authorization_url: string };
    expect(started.status).toBe("authorization_required");
    expect(await portal.mcp_start_signin!("erp", callback).catch((e: Error) => e.message)).toContain("already open");

    // The user signs in; the server sends the browser back to the Portal's callback.
    const back = new URL((await fetch(started.authorization_url, { redirect: "manual" })).headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(callback);
    const code = back.searchParams.get("code");
    expect(await portal.mcp_oauth_callback!("erp", code, "forged-state", null, null)).toBe("expired");
    expect(await portal.mcp_oauth_callback!("erp", code, back.searchParams.get("state"), null, null)).toBe("ok");
    expect(await portal.mcp_oauth_callback!("erp", code, back.searchParams.get("state"), null, null)).toBe("rejected");

    expect(await portal.mcp_signin!(started.flow_id)).toMatchObject({ status: "approved" });
    const listed = (await portal.mcp_servers!()) as { servers: Array<{ name: string; status: string; signed_in: boolean }> };
    expect(listed.servers.find((s) => s.name === "erp")).toMatchObject({ status: "connected", signed_in: true });
    const saved = JSON.parse(readFileSync(join(root, "mcp-tokens", "erp.json"), "utf8")) as { access_token: string };
    expect(saved.access_token).toBe("session-1");
  }, 30_000);

  test("a signed-in server renews its session before it ends, with no tool call in between", async () => {
    const home = tempDir();
    const { origin, refreshed } = oauthServer();
    const tokens = join(home, "mcp-tokens");
    mkdirSync(tokens, { recursive: true });
    // Due for refresh in a moment: the session still has 61 seconds, refresh opens a minute before the end.
    writeFileSync(join(tokens, "erp.json"), JSON.stringify({ access_token: "session-0", token_type: "Bearer", refresh_token: "session-0", expires_at: Date.now() / 1000 + 61 }));
    writeFileSync(join(tokens, "erp.client.json"), JSON.stringify({ client_id: "nako-client", redirect_uris: ["http://127.0.0.1:41265/callback"] }));
    writeFileSync(
      join(tokens, "erp.meta.json"),
      JSON.stringify({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"] }),
    );
    const manager = new McpManager({ registry: new ToolRegistry(), profileHome: home, servers: { erp: { url: `${origin}/mcp`, auth: "oauth" } } });
    cleanups.push(() => manager.shutdown());

    expect(await manager.start("erp")).toMatchObject({ state: "connected" });
    expect(refreshed).toEqual([]);
    await Bun.sleep(1500);

    expect(refreshed).toEqual(["session-0"]);
    const saved = JSON.parse(readFileSync(join(tokens, "erp.json"), "utf8")) as { access_token: string };
    expect(saved.access_token).toBe("session-1");
  }, 30_000);
});
