import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { gitTools } from "../delegation/git.ts";
import { NakoRuntime } from "../runtime.ts";

const repo = "project/app", path = "src/add.py", sha = "a".repeat(40), head = "b".repeat(40);
const draft = { repo: "sandbox/app", id: 3, installation: 4, safeToShare: true, noAutomation: true };
const grant = { repo, id: 1, installation: 2, safeToShare: true, base: "main", sha, files: [path], draft };
const file = { path, content: "return a + b" };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function setup() {
  const rootHome = mkdtempSync(join(tmpdir(), "delegated-git-"));
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  cleanups.push(async () => { await runtime.close(); rmSync(rootHome, { recursive: true, force: true }); });
  const vault = runtime.vault();
  vault.put("DELEGATED_GITHUB_APP_ID", "123");
  vault.put("DELEGATED_GITHUB_PRIVATE_KEY", privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  const github = {
    active: true, broadToken: false, loseResponse: false, revokeAfterForkCheck: false, parent: 1, visibility: "private", forkRef: sha, ref: sha, source: "return a - b", blobs: 0,
    entries: ["src/private.py", path].map(name => ({ path: name, type: "blob", mode: "100644", sha: "c".repeat(40), size: 12 })),
    writes: [] as string[], pulls: [] as unknown[], tree: [] as unknown[],
  };
  const base = { id: 1, full_name: repo, visibility: "private", private: true, default_branch: "main" };
  const fork = { ...base, id: 3, full_name: draft.repo, fork: true };
  function token(auth: string, route: string, ids: number[], permissions: object) {
    const [header, payload, signature] = auth.split(".");
    if (!verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url"))) throw Error();
    const target = route === "/app/installations/2/access_tokens" ? base : fork;
    if (ids.join() !== String(target.id)) throw Error();
    return Response.json({ token: `ghs_fixture${target.id}`, repositories: [target], permissions: github.broadToken ? { ...permissions, actions: "write" } : permissions }, { status: 201 });
  }
  function createTree(body: { base_tree: string; tree: unknown[] }) {
    if (body.base_tree !== "d".repeat(40)) throw Error("would discard unrelated files");
    github.tree = body.tree;
    return Response.json({ sha: "e".repeat(40) }, { status: 201 });
  }
  const api = async (url: string, init: RequestInit) => {
    const route = url.replace(/^https:\/\/api\.github\.com/, "");
    const auth = new Headers(init.headers).get("authorization")!.slice(7);
    const body = JSON.parse(String(init.body ?? "{}"));
    if (route.startsWith("/app/installations/")) return token(auth, route, body.repository_ids, body.permissions);
    const onBase = route.startsWith(`/repos/${repo}`);
    if (auth !== `ghs_fixture${onBase ? 1 : 3}` || init.redirect !== "error") throw Error();
    if (init.method === "POST") github.writes.push(route);
    switch (route) {
      case `/repos/${repo}`: return Response.json(base);
      case `/repos/${draft.repo}`: return Response.json({ ...fork, visibility: github.visibility, parent: { id: github.parent } });
      case `/repos/${draft.repo}/git/ref/heads/main`:
        github.active = !github.revokeAfterForkCheck;
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: github.forkRef } });
      case `/repos/${repo}/git/ref/heads/main`: return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: github.ref } });
      case `/repos/${repo}/git/commits/${sha}`: return Response.json({ sha, tree: { sha: "d".repeat(40) } });
      case `/repos/${repo}/git/trees/${"d".repeat(40)}?recursive=1`: return Response.json({ truncated: false, tree: github.entries });
      case `/repos/${repo}/git/blobs/${"c".repeat(40)}`:
        github.blobs++;
        return Response.json({ encoding: "base64", content: Buffer.from(github.source).toString("base64") });
      case `/repos/${draft.repo}/git/trees`: return createTree(body);
      case `/repos/${draft.repo}/git/commits`: return Response.json({ sha: head }, { status: 201 });
      case `/repos/${draft.repo}/git/refs`: return Response.json({ ref: body.ref, object: { sha: body.sha } }, { status: 201 });
      case `/repos/${repo}/pulls`:
        github.pulls.push(body);
        if (github.loseResponse) throw Error(`failed request with ${auth}`);
        return Response.json({ number: 7, draft: body.draft, state: "open", head: { ref: body.head.split(":")[1], repo: fork, sha: head }, base: { ref: body.base, repo: base, sha } }, { status: 201 });
      default: throw Error(`unexpected request with ${auth}`);
    }
  };
  const check = async () => { if (!github.active) throw Error("private decision"); };
  const call = (name: string, args: unknown, grants: unknown = [grant], sessionId = "chat") => {
    const registry = new ToolRegistry();
    registry.registerAll(gitTools({ runtime, requester: "portal:guest", sessionId: "chat", grant: { github: grants }, check }, api));
    return registry.call(name, args, { sessionId, accountId: "guest", rootHome, cwd: rootHome });
  };
  return { github, vault, call };
}

const denied = { error: expect.any(String) };

test("only the granted regular source at the pinned revision is visible, never a link target, credential or changed branch", async () => {
  const { github, call, vault } = await setup();
  const read = () => call("github_read", { repo, path });
  expect(await read()).toMatchObject({ content: "return a - b", sha });
  expect(await call("github_read", { repo, path }, [{ ...grant, safeToShare: false }])).toMatchObject(denied);
  expect(await call("github_read", { repo, path: "src/private.py" })).toMatchObject(denied);
  expect(await call("github_read", { repo: "other/app", path })).toMatchObject(denied);
  github.broadToken = true;
  expect(await read()).toMatchObject(denied);
  github.broadToken = false;
  github.entries[1].mode = "120000";
  expect(await read()).toMatchObject(denied);
  github.entries[1].mode = "100644";
  github.ref = head;
  expect(await read()).toMatchObject(denied);
  expect(github.blobs).toBe(1);
  github.ref = sha;
  github.source = "-----BEGIN PRIVATE KEY-----";
  expect(await read()).toMatchObject(denied);
  vault.put("EXAMPLE", "sample-secret");
  github.source = "return 'sample-secret'";
  expect(await read()).toMatchObject(denied);
  github.source = "return 0";
  vault.remove("DELEGATED_GITHUB_PRIVATE_KEY");
  vault.put("GITHUB_TOKEN", "unrelated");
  expect(await read()).toMatchObject(denied);
  expect(github.writes).toEqual([]);
});

test("no writes without an active, exact file grant, automation opt-out and verified fork", async () => {
  const { github, call } = await setup();
  const propose = (grants = [grant], files = [file]) => call("github_draft", { repo, files }, grants);
  expect(await propose([])).toMatchObject(denied);
  expect(await call("github_draft", { repo, files: [file] }, [grant], "other")).toMatchObject(denied);
  expect(await propose([grant], [file, { path: "src/private.py", content: "print(0)" }])).toMatchObject(denied);
  expect(await propose([{ ...grant, draft: { ...draft, noAutomation: false } }])).toMatchObject(denied);
  expect(await propose([{ ...grant, draft: { ...draft, safeToShare: false } }])).toMatchObject(denied);
  github.visibility = "internal";
  expect(await propose()).toMatchObject(denied);
  github.visibility = "private";
  github.forkRef = head;
  expect(await propose()).toMatchObject(denied);
  github.forkRef = sha;
  github.entries.push({ ...github.entries[1], path: ".github/workflows/watch.yml" });
  expect(await propose()).toMatchObject(denied);
  github.entries.pop();
  github.parent = 9;
  expect(await propose()).toMatchObject(denied);
  github.parent = 1;
  github.revokeAfterForkCheck = true;
  expect(await propose()).toMatchObject(denied);
  expect(github.writes).toEqual([]);
});

test("a retry across registries opens only one draft, changing only the fork, even after losing the receipt", async () => {
  const { github, call } = await setup();
  const propose = (change = file) => call("github_draft", { repo, files: [change] });
  const results = await Promise.all([propose(), propose()]);
  const receipt = { pr: 7, sha: head };
  expect(results).toContainEqual(receipt);
  expect(await propose()).toEqual(receipt);
  expect(github.tree).toEqual([{ ...file, mode: "100644", type: "blob" }]);
  expect(github.pulls).toMatchObject([{ draft: true, base: "main", head: expect.stringMatching(/^sandbox:/), maintainer_can_modify: false }]);
  expect(github.writes.filter(route => !route.startsWith(`/repos/${draft.repo}/`))).toEqual([`/repos/${repo}/pulls`]);
  github.loseResponse = true;
  const other = { path, content: "return a * b" };
  const lost = await propose(other);
  expect(JSON.stringify(lost)).not.toContain("ghs_fixture");
  expect(lost).toMatchObject(denied);
  github.loseResponse = false;
  const writes = [...github.writes];
  expect(await propose(other)).toMatchObject(denied);
  expect(github.writes).toEqual(writes);
  expect(github.pulls).toHaveLength(2);
});
