import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { workGithub } from "../delegation/work-github.ts";
import { NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const token = "example-user-credential";
const path = "/repos/example/project/pulls/12";

async function setup(reply: (request: Request) => Response | Promise<Response>) {
  const rootHome = mkdtempSync(join(tmpdir(), "work-github-"));
  const open = async () => new NakoRuntime({ rootHome, database: await openDatabase(join(rootHome, "test.db")) });
  let runtime = await open();
  const original = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    requests.push(request);
    return reply(request);
  }, { preconnect: original.preconnect });
  cleanups.push(async () => {
    globalThis.fetch = original;
    await runtime.close();
    rmSync(rootHome, { recursive: true, force: true });
  });
  const access = { active: true, writable: true, token };
  const caller = { sessionId: "s1", accountId: "member", rootHome, cwd: rootHome };
  function call(args: unknown, eventId = "first") {
    const registry = new ToolRegistry();
    registry.register(workGithub({ runtime, requester: "portal:member", sessionId: caller.sessionId, grant: {}, eventId,
      check: async () => { if (!access.active) throw Error("private access diagnostic"); },
      checkWrite: async () => { if (!access.writable) throw Error("private write diagnostic"); },
    }, async () => {
      if (!access.token) throw Error("private vault diagnostic");
      return access.token;
    }, async rejected => { if (rejected === access.token) access.token = ""; }));
    return registry.call("github_api", args, caller);
  }
  return { access, requests, call, restart: async () => {
    await runtime.close();
    runtime = await open();
    return JSON.stringify(await runtime.store.kvWithPrefix(""));
  } };
}

test("only the scoped GitHub endpoint receives authorization and the caller gets the requested diff, not a redirect", async () => {
  const diff = "diff --git a/main.ts b/main.ts";
  const { requests, call } = await setup(request => {
    if (request.url.endsWith("/archive")) return Response.redirect("https://elsewhere.example.test");
    return request.headers.get("authorization") === `Bearer ${token}` && request.headers.get("accept") === "application/vnd.github.diff"
      ? new Response(diff) : new Response(null, { status: 403 });
  });
  for (const bad of [{ path: "//elsewhere.example.test" }, { path: "https://elsewhere.example.test" },
    { path, headers: { Authorization: "other" } }, { path, query: { access_token: "other" } }]) {
    expect(await call(bad)).toHaveProperty("error");
  }
  expect(await call({ path, accept: "diff", query: { per_page: 25 } })).toEqual({ status: 200, body: diff });
  expect(await call({ path: "/archive" })).toHaveProperty("error");
  expect(requests.map(r => r.url)).toEqual([`https://api.github.com${path}?per_page=25`, "https://api.github.com/archive"]);
  expect(requests.at(-1)!.redirect).not.toBe("follow");
});

test("a denied user gets reconnect guidance without diagnostics, retries, or another identity; only 401 invalidates", async () => {
  let status = 403;
  const { access, requests, call } = await setup(() => Response.json({ message: token }, { status }));
  for (status of [403, 401]) {
    const result = await call({ path });
    expect(result).toMatchObject({ error: expect.stringMatching(/reconnect/i), status });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(access.token).toBe(status === 401 ? "" : token);
  }
  const result = await call({ path });
  expect(result).toMatchObject({ error: expect.stringMatching(/reconnect/i) });
  expect(JSON.stringify(result)).not.toContain("private vault");
  expect(requests).toHaveLength(2);
});

test("workspace loss stops writes including GraphQL and revoked readers do not receive an in-flight result", async () => {
  const { access, requests, call } = await setup(() => {
    access.active = false;
    return Response.json({ private: "contents" });
  });
  access.writable = false;
  for (const args of [{ path, method: "PATCH", body: { state: "closed" } },
    { path: "/graphql", method: "POST", body: { query: "mutation { example }" } }]) {
    expect(await call(args)).toHaveProperty("error");
  }
  expect(requests).toHaveLength(0);
  expect(await call({ path })).toHaveProperty("error");
  expect(await call({ path })).toHaveProperty("error");
  expect(requests).toHaveLength(1);
});

test("concurrent edits and lost receipts never resend on replay, even after restart; the outbox retains no payloads", async () => {
  const edits: unknown[] = [];
  const { call, restart } = await setup(async request => {
    if (request.method !== "PUT") return new Response(null, { status: 405 });
    edits.push(await request.json());
    if (edits.length === 2) throw Error(token);
    return Response.json({ sha: "private-result", token: "runner-credential", message: `echo ${token}`,
      download_url: "https://example.test/file?token=temporary-link" });
  });
  const body = { message: "private-commit", content: "cHJpdmF0ZQ==" };
  const args = { method: "PUT", path: "/repos/example/project/contents/private-file", body };
  const reordered = { ...args, body: { content: body.content, message: body.message } };
  const results = await Promise.all([call(args), call(reordered)]);
  expect(results).toContainEqual(expect.objectContaining({ status: 200, body: expect.objectContaining({ sha: "private-result" }) }));
  for (const value of [token, "runner-credential", "temporary-link"]) expect(JSON.stringify(results)).not.toContain(value);
  expect(edits).toEqual([body]);
  await restart();
  await call(args);
  expect(edits).toEqual([body]);
  const failed = await call(args, "second");
  expect(failed).toMatchObject({ error: expect.stringMatching(/do not retry/i) });
  expect(JSON.stringify(failed)).not.toContain(token);
  const stored = await restart();
  for (const value of [token, body.message, body.content, "private-result", "private-file"]) expect(stored).not.toContain(value);
  expect(await call(reordered, "second")).toHaveProperty("error");
  expect(await call(args, "third")).toHaveProperty("error");
  expect(edits).toEqual([body, body]);
});
