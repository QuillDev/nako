import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { teamRepoTools } from "../delegation/team-repos.ts";
import { NakoRuntime } from "../runtime.ts";

const repo = "project/app", path = "src/add.py", sha = "a".repeat(40), head = "b".repeat(40);
const draft = { repo: "sandbox/app", id: 3, installation: 4, safeToShare: true, noAutomation: true };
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
    owner: "Organization", messages: [] as string[], forkPR: false,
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
  function review(route: string) {
    switch (route) {
      case `/repos/${repo}/pulls/4`: return Response.json({ number: 4, state: "open",
        base: { ref: "main", repo: base, sha }, head: { repo: github.forkPR ? fork : base, sha: head } });
      case `/repos/${repo}/git/commits/${head}`:
        return Response.json({ sha: head, tree: { sha: (github.ref === head ? "d" : "f").repeat(40) } });
      case `/repos/${repo}/git/trees/${"f".repeat(40)}?recursive=1`: return Response.json({ truncated: false,
        tree: github.entries.map(entry => ({ ...entry, sha: "e".repeat(40) })) });
      case `/repos/${repo}/git/blobs/${"e".repeat(40)}`: return Response.json({ encoding: "base64", content: Buffer.from("return a + b").toString("base64") });
      default: throw Error(`unexpected route: ${route}`);
    }
  }
  const api = async (url: string, init: RequestInit) => {
    const route = url.replace(/^https:\/\/api\.github\.com/, "");
    const auth = new Headers(init.headers).get("authorization")!.slice(7);
    const body = JSON.parse(String(init.body ?? "{}"));
    if (route.startsWith("/app/installations/")) return token(auth, route, body.repository_ids, body.permissions);
    const target = route.startsWith(`/repos/${repo}`) ? base : fork;
    if (auth !== `ghs_fixture${target.id}` || init.redirect !== "error") throw Error();
    if (init.method === "POST") github.writes.push(route);
    switch (route) {
      case `/repos/${repo}`: return Response.json({ ...base, owner: { type: github.owner } });
      case `/repos/${draft.repo}`: return Response.json({ ...fork, visibility: github.visibility, parent: { id: github.parent } });
      case `/repos/${draft.repo}/git/ref/heads/main`:
        github.active = !github.revokeAfterForkCheck;
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: github.forkRef } });
      case `/repos/${repo}/git/ref/heads/main`: return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: github.ref } });
      case `/repos/${repo}/git/commits/${github.ref}`: return Response.json({ sha: github.ref, tree: { sha: "d".repeat(40) } });
      case `/repos/${repo}/git/trees/${"d".repeat(40)}?recursive=1`: return Response.json({ truncated: false, tree: github.entries });
      case `/repos/${repo}/git/blobs/${"c".repeat(40)}`:
        github.blobs++;
        return Response.json({ encoding: "base64", content: Buffer.from(github.source).toString("base64") });
      case `/repos/${target.full_name}/git/trees`: return createTree(body);
      case `/repos/${target.full_name}/git/commits`:
        github.messages.push(body.message);
        return Response.json({ sha: head }, { status: 201 });
      case `/repos/${target.full_name}/git/refs`: return Response.json({ ref: body.ref, object: { sha: body.sha } }, { status: 201 });
      case `/repos/${repo}/pulls`:
        github.pulls.push(body);
        if (github.loseResponse) throw Error(`failed request with ${auth}`);
        return Response.json({ number: 7, draft: body.draft, state: "open",
          head: { ref: body.head.split(":").at(-1), repo: body.head.includes(":") ? fork : base, sha: head },
          base: { ref: body.base, repo: base, sha },
        }, { status: 201 });
      default: return review(route);
    }
  };
  const check = async () => { if (!github.active) throw Error("private decision"); };
  function team(platform = "portal", settings: object = {}) {
    const config = AppConfigSchema.parse({ slack: {
      default_profile: { team: "TTEST", permissions: "Read and propose code" },
      team_repos: [shared], ...settings,
    } });
    const registry = new ToolRegistry();
    registry.registerAll(teamRepoTools({ runtime, requester: `${platform}:guest`, sessionId: "chat", grant: {}, check }, config, api));
    return (name: string, args: object, sessionId = "chat") => registry.call(name, { repo, ...args }, {
      sessionId, platform, restricted: true, accountId: "guest", rootHome: "", cwd: "",
    });
  }
  return { github, vault, team };
}

const denied = { error: expect.any(String) };

const shared = { team: "TTEST", repo, base: "main", id: 1, installation: 2, app_id: 123, key: "DELEGATED_GITHUB_PRIVATE_KEY", roots: ["src/"], allow_same_repo: true };
const proposal = { title: "Add the values", edits: [{ path, before: "a - b", after: "a + b" }] };

test("team browsing follows the configured branch and exposes only shared regular source, never channel-only or personal repos", async () => {
  const { github, team, vault } = await setup();
  const find = "team_find_source", read = "team_read_source";
  const channel = { ...shared, preset: "internal" };
  for (const settings of [
    { default_profile: undefined }, { team_repos: [{ ...shared, team: "TOTHER" }] },
    { team_repos: undefined, draft_channels: { CTEST: channel } },
  ]) expect(await team("slack", settings)(find, { contains: "" })).toMatchObject(denied);
  expect(await team("other")(read, { path })).toMatchObject(denied);
  expect(await team()(read, { path }, "wrong")).toMatchObject(denied);
  expect(await team()(read, { path, repo: "private/other" })).toMatchObject(denied);
  github.owner = "User";
  expect(await team()(read, { path })).toMatchObject(denied);
  github.owner = "Organization";
  const blocked = ["src-old/code.ts", "src/deploy.ts", "src/app.config.ts", "src/policy.ts", "src/secrets.ts", "src/link.ts"];
  for (const name of blocked) github.entries.push({ ...github.entries[0], path: name, mode: name.endsWith("link.ts") ? "120000" : "100644" });
  const call = team("slack");
  expect(await call(find, { contains: "" })).toMatchObject({ paths: ["src/private.py", path], base: "main" });
  for (const name of blocked) expect(await call(read, { path: name })).toMatchObject(denied);
  expect(github.blobs).toBe(0);
  expect(await team("discord")(read, { path })).toMatchObject({ content: "return a - b", sha });
  github.ref = head;
  github.entries.push({ ...github.entries[0], path: "src/new/form.tsx" });
  const fresh = team();
  expect(await fresh(find, { contains: "FORM" })).toMatchObject({ paths: ["src/new/form.tsx"], sha: head });
  expect(await fresh(read, { path: "src/new/form.tsx" })).toMatchObject({ content: "return a - b", sha: head });
  vault.put("EXAMPLE", "sensitive-example");
  github.source = "sensitive-example";
  expect(await team()(read, { path })).toMatchObject(denied);
  expect(github.writes).toEqual([]);
});

test("team proposals require writable scope, live access and exact edits to the revision read; retries cannot duplicate a PR", async () => {
  const { github, team } = await setup();
  const read = "team_read_source", open = "team_open_pr";
  const viewer = team("slack", { team_repos: [{ ...shared, allow_same_repo: undefined }] });
  expect(await viewer(read, { path })).toMatchObject({ content: "return a - b" });
  expect(await viewer(open, proposal)).toMatchObject(denied);
  const author = team();
  expect(await author(open, proposal)).toMatchObject(denied);
  expect(await author(read, { path })).toMatchObject({ content: "return a - b" });
  expect(await author(open, { ...proposal, edits: [{ path, before: "unknown", after: "a" }] })).toMatchObject(denied);
  github.ref = head;
  expect(await author(open, proposal)).toMatchObject(denied);
  github.ref = sha;
  github.active = false;
  expect(await author(open, proposal)).toMatchObject(denied);
  expect(github.writes).toEqual([]);
  github.active = true;
  const receipt = { url: `https://github.com/${repo}/pull/7` };
  expect(await author(open, proposal)).toMatchObject(receipt);
  const retry = team();
  await retry(read, { path });
  expect(await retry(open, { ...proposal, title: "Correct addition" })).toMatchObject(receipt);
  expect(github.tree).toEqual([{ ...file, mode: "100644", type: "blob" }]);
  expect(github.messages).toEqual([expect.stringContaining("[skip ci]")]);
  expect(github.pulls).toMatchObject([{ draft: false, base: "main", head: expect.stringMatching(/^delegated\//), maintainer_can_modify: false }]);
  github.loseResponse = true;
  const slack = team("slack");
  await slack(read, { path });
  expect(await slack(open, proposal)).toMatchObject(denied);
  const writes = [...github.writes];
  github.loseResponse = false;
  expect(await slack(open, proposal)).toMatchObject(denied);
  expect(github.writes).toEqual(writes);
  expect(github.pulls).toHaveLength(2);
});

test("a teammate reviews changed source only in shared paths on the configured repo and branch, never a fork", async () => {
  const { github, team } = await setup();
  const review = () => team("discord")("team_review_source", { pr: 4, path });
  github.forkPR = true;
  expect(await review()).toMatchObject(denied);
  github.forkPR = false;
  github.entries.push({ ...github.entries[0], path: "src/policy.ts" });
  expect(await team()("team_review_source", { pr: 4, path: "src/policy.ts" })).toMatchObject(denied);
  expect(await review()).toMatchObject({ before: "return a - b", after: "return a + b", head });
  expect(github.writes).toEqual([]);
});

const add = (name: string) => ({ path: name, before: "", after: "return 1" });

test("a team PR can add source files but cannot overwrite unseen files or escape the shared source tree", async () => {
  const { github, team } = await setup();
  const author = team();
  github.entries.push({ ...github.entries[0], path: "src/link", mode: "120000" });
  for (const name of [path, "src/link/a.ts", "other/add.py", "src/config.ts", "src/add.config.ts", "src/ci/build.ts", "src/a.md"]) {
    expect(await author("team_open_pr", { ...proposal, edits: [add(name)] })).toMatchObject(denied);
  }
  expect(github.writes).toEqual([]);
  expect(await author("team_open_pr", { ...proposal, edits: [add("src/add.ts"), add("src/Add.ts")] })).toMatchObject(denied);
  expect(github.writes).toEqual([]);
  const edits = Array.from({ length: 21 }, (_, i) => add(`src/new/file${String(i).padStart(2, "0")}.py`));
  expect(await author("team_open_pr", { ...proposal, edits, draft: true })).toHaveProperty("url");
  expect(github.tree).toEqual(edits.map(edit => expect.objectContaining({ path: edit.path, content: edit.after })));
  expect(github.pulls).toMatchObject([{ draft: true }]);
});
