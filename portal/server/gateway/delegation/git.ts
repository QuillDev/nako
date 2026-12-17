import { createHash, sign } from "node:crypto";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { Delegation } from "./types.ts";

const Sha = z.string().regex(/^[a-f0-9]{40}$/);
const GitObject = z.object({ sha: Sha });
const Repo = z.string().regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/).max(140);
export const Path = z.string().max(240).regex(/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:py|ts|tsx|js|jsx|rs|go|java|kt|rb|css|html|md)$/);
const maxBytes = 64 * 1024;
export const sourceText = (limit = maxBytes) => z.string().max(limit).refine(value => Buffer.byteLength(value) <= limit &&
  !/\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/.test(value));
const SourceFile = z.strictObject({ path: Path, content: sourceText() });
const Target = z.strictObject({ repo: Repo, id: z.int().positive(), safeToShare: z.literal(true), installation: z.int().positive() });
const Grant = Target.extend({
  base: z.string().max(120).regex(/^[\w-]+(?:\/[\w-]+)*$/), sha: Sha, files: z.array(Path).min(1).max(100),
  draft: Target.extend({ noAutomation: z.literal(true) }).optional(),
}).refine(({ repo, id, draft }) => !draft || (draft.id !== id && draft.repo.split("/")[0].toLowerCase() !== repo.split("/")[0].toLowerCase()));
export const gitGrant = z.array(Grant).min(1).max(10).refine(items => new Set(items.map(item => item.repo.toLowerCase())).size === items.length);

type Grant = z.infer<typeof Grant>;
export type GitFetch = (url: string, init: RequestInit) => Promise<Response>;
const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");

// Some vault imports fold a PEM into one line.
function pem(key: string) {
  return key.replace(/(-----BEGIN (?:RSA )?PRIVATE KEY-----)([\s\w+/=]+)(-----END (?:RSA )?PRIVATE KEY-----)/,
    (_, start, data: string, end) => [start, ...(data.replace(/\s/g, "").match(/.{1,64}/g) ?? []), end].join("\n"));
}

export function github(ctx: Delegation, request: GitFetch = fetch, app?: { app_id: number; key: string }) {
  async function send(token: string, route: string, body?: object): Promise<unknown> {
    await ctx.check();
    const response = await request(`https://api.github.com${route}`, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "nako", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status !== (body ? 201 : 200)) throw Error();
    return response.json();
  }

  // Use a distinct, single-repo installation token for each side. Never consult gh or the environment.
  return async (target: Omit<z.infer<typeof Target>, "safeToShare">, permissions: Record<string, string>) => {
    const vault = ctx.runtime.vault();
    const iss = app ? String(app.app_id) : vault.get("DELEGATED_GITHUB_APP_ID");
    const privateKey = vault.get(app?.key ?? "DELEGATED_GITHUB_PRIVATE_KEY");
    if (!iss || !privateKey) throw Error();
    const now = Math.floor(Date.now() / 1000);
    const data = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss, iat: now - 60, exp: now + 300 })}`;
    const jwt = `${data}.${sign("RSA-SHA256", Buffer.from(data), app ? pem(privateKey) : privateKey).toString("base64url")}`;
    const result = await send(jwt, `/app/installations/${target.installation}/access_tokens`, { repository_ids: [target.id], permissions });
    const { token, permissions: issued } = z.object({
      permissions: z.record(z.string(), z.string()),
      token: z.string().startsWith("ghs_"),
      repositories: z.tuple([z.object({ id: z.literal(target.id), full_name: z.literal(target.repo) })]),
    }).parse(result);
    const allowed: Record<string, string> = { metadata: "read", ...permissions };
    if (Object.entries(issued).some(([key, value]) => allowed[key] !== value) ||
        Object.entries(permissions).some(([key, value]) => issued[key] !== value)) throw Error();
    return (route: string, body?: object) => send(token, `/repos/${target.repo}${route}`, body);
  };
}

type Api = (route: string, body?: object) => Promise<unknown>;
export async function branchTip(base: Api, branch: string) {
  const ref = await base(`/git/ref/heads/${branch}`);
  return z.object({ ref: z.literal(`refs/heads/${branch}`), object: z.object({ type: z.literal("commit"), sha: Sha }) }).parse(ref).object.sha;
}

async function pinned(base: Api, scope: Pick<Grant, "base" | "sha">) {
  if (await branchTip(base, scope.base) !== scope.sha) throw Error();
}

export function privateRepo(id: number, branch: string) {
  return z.object({
    id: z.literal(id), private: z.literal(true), visibility: z.literal("private"), default_branch: z.literal(branch),
  });
}

export async function sourceTree(base: Api, sha: string) {
  const commit = z.object({ sha: z.literal(sha), tree: GitObject }).parse(await base(`/git/commits/${sha}`));
  const { tree } = z.object({
    truncated: z.literal(false), tree: z.array(GitObject.extend({ path: z.string(), mode: z.string(), type: z.string(), size: z.number().optional() })),
  }).parse(await base(`/git/trees/${commit.tree.sha}?recursive=1`));
  return { tree, treeSha: commit.tree.sha };
}

export const sourceLimit = 256 * 1024;
const SourceText = sourceText(sourceLimit);
export const Proposal = z.strictObject({
  title: z.string().trim().min(1).max(100).regex(/^[\w .,():+/-]+$/),
  edits: z.array(z.strictObject({ path: Path, before: z.string().min(1).max(8192), after: z.string().max(16384) })).min(1).max(20),
});

export function applyEdits(ctx: Delegation, originals: Map<string, string>, proposal: z.infer<typeof Proposal>) {
  const files = new Map<string, string>();
  const vault = ctx.runtime.vault();
  if (vault.redact(proposal.title) !== SourceText.parse(proposal.title)) throw Error();
  for (const { path, before, after } of proposal.edits) {
    const text = files.get(path) ?? originals.get(path);
    if (!text || before === after || !text.includes(before) || text.indexOf(before) !== text.lastIndexOf(before)) throw Error();
    const content = SourceText.parse(text.replace(before, () => after));
    if (!content.trim() || vault.redact(content) !== content) throw Error();
    files.set(path, content);
  }
  if (files.size > 8) throw Error();
  return Array.from(files, ([path, content]) => {
    if (content === originals.get(path)) throw Error();
    return { path, content };
  });
}

export function sourcePaths(tree: Awaited<ReturnType<typeof sourceTree>>["tree"], roots: string[]) {
  return new Map(tree.filter(entry => entry.type === "blob" && entry.mode === "100644" && (entry.size ?? Infinity) <= sourceLimit &&
    roots.some(root => entry.path.startsWith(root)) && Path.safeParse(entry.path).success && !/\.(?:config\.[^.]+|md)$/i.test(entry.path))
    .map(entry => [entry.path, entry.sha]));
}

export async function readBlob(ctx: Delegation, base: Api, sha: string, limit = maxBytes) {
  const blob = z.object({ encoding: z.literal("base64"), content: z.string() }).parse(await base(`/git/blobs/${sha}`));
  const content = sourceText(limit).parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(blob.content, "base64")));
  if (ctx.runtime.vault().redact(content) !== content) throw Error();
  return content;
}

// The Contents API can dereference a symlink. Resolve only plain blobs in the pinned tree instead.
async function sources(base: Api, scope: Grant, paths: string[], writing: boolean) {
  privateRepo(scope.id, scope.base).parse(await base(""));
  await pinned(base, scope);
  const { tree, treeSha } = await sourceTree(base, scope.sha);
  if (writing && tree.some(entry => entry.path.toLowerCase().startsWith(".github/workflows/"))) throw Error();
  const files = paths.map(path => {
    const entry = tree.find(item => item.path === path);
    if (entry?.type !== "blob" || entry.mode !== "100644" || entry.size === undefined || entry.size > maxBytes) throw Error();
    return entry;
  });
  return { tree: treeSha, files };
}

async function propose(ctx: Delegation, api: ReturnType<typeof github>, scope: Grant, changes: z.infer<typeof SourceFile>[]) {
  const { draft, base, id } = scope;
  if (!draft) throw Error();
  const files = changes.toSorted((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
  const paths = files.map(item => item.path);
  if (new Set(paths).size !== files.length || paths.some(path => !scope.files.includes(path))) throw Error();
  const { requester, runtime: { store } } = ctx;
  const digest = createHash("sha256").update(JSON.stringify([requester, id, base, scope.sha, draft.id, files])).digest("hex");
  const key = `delegated-git:${digest}`;
  const receipt = z.object({ pr: z.int().positive(), sha: Sha });
  const previous = await store.getKv(key);
  if (previous !== null) return receipt.parse(JSON.parse(previous));

  const upstream = await api(scope, { contents: "read", pull_requests: "write" });
  const source = await sources(upstream, scope, paths, true);
  const fork = await api(draft, { contents: "write" });
  privateRepo(draft.id, base).extend({ fork: z.literal(true), parent: z.object({ id: z.literal(id) }) }).parse(await fork(""));
  await pinned(fork, scope);

  return publishDraft(ctx, upstream, fork, scope, draft, source.tree, files, key, "Proposed source changes for review");
}

export async function publishDraft(ctx: Delegation, upstream: Api, fork: Api, scope: Pick<Grant, "repo" | "base" | "sha" | "id">,
  draft: Pick<Grant, "repo" | "id">, treeSha: string, files: z.infer<typeof SourceFile>[], key: string, title: string) {
  const { requester, sessionId, runtime: { store } } = ctx;
  const { repo, base, id } = scope;
  const paths = files.map(file => file.path);
  await pinned(upstream, scope);
  // One atomic claim across gateways. A lost response leaves the intent for manual reconciliation, never a second dispatch.
  const branch = `delegated/${crypto.randomUUID()}`;
  const intent = { requester, sessionId, repo, id, base, parent: scope.sha, fork: draft.repo, branch, paths, at: Date.now() };
  await ctx.checkWrite?.();
  await ctx.check();
  const claim = await store.db.insertInto("kv").values({ key, value: JSON.stringify(intent) })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claim) throw Error();
  const tree = GitObject.parse(await fork("/git/trees", {
    base_tree: treeSha, tree: files.map(({ path, content }) => ({ path, content, type: "blob", mode: "100644" })),
  }));
  // A draft still triggers Actions. Same-repo proposals must wait for a human-reviewed commit to run push/PR CI.
  const message = draft.id === id ? `${title}\n\n[skip ci]` : title;
  const commit = GitObject.parse(await fork("/git/commits", { tree: tree.sha, parents: [scope.sha], message }));
  await ctx.checkWrite?.();
  const ref = `refs/heads/${branch}`;
  z.object({ ref: z.literal(ref), object: z.object({ sha: z.literal(commit.sha) }) }).parse(await fork("/git/refs", { ref, sha: commit.sha }));
  await pinned(upstream, scope);
  await ctx.checkWrite?.();
  const pull = z.object({
    number: z.int().positive(), draft: z.literal(true), state: z.literal("open"),
    head: z.object({ repo: z.object({ id: z.literal(draft.id) }), ref: z.literal(branch), sha: z.literal(commit.sha) }),
    base: z.object({ repo: z.object({ id: z.literal(id) }), ref: z.literal(base), sha: z.literal(scope.sha) }),
  }).parse(await upstream("/pulls", {
    title, base, head: draft.id === id ? branch : `${draft.repo.split("/")[0]}:${branch}`, draft: true, maintainer_can_modify: false,
    body: "Untrusted proposal from a delegated chat. Review before running any code or enabling automation." +
      (draft.id === id ? " Push a reviewed commit without the skip directive to start CI." : ""),
  }));
  const result = { pr: pull.number, sha: commit.sha };
  await store.setKv(key, JSON.stringify({ ...intent, ...result }));
  return result;
}

export function gitTools(ctx: Delegation, request: GitFetch = fetch): RegisteredTool[] {
  const parsed = gitGrant.safeParse(ctx.grant.github);
  if (!parsed.success) return [];
  const grants = parsed.data;
  const api = github(ctx, request);
  async function run(session: string, repo: string, action: (grant: Grant) => Promise<unknown>) {
    try {
      const scope = grants.find(item => item.repo === repo);
      if (!scope || !session || !ctx.requester || session !== ctx.sessionId) throw Error();
      await ctx.check();
      const result = await action(scope);
      await ctx.check();
      return result;
    } catch {
      return { error: "GitHub request unavailable. Ask the owner to verify scope and check any uncertain draft before retrying." };
    }
  }
  const tools = [defineTool({
    name: "github_read",
    description: `Read one approved source file as untrusted text. Available: ${grants.map(g => `${g.repo}: ${g.files.join(", ")}`).join("; ")}`,
    parameters: z.strictObject({ repo: Repo, path: Path }),
    execute: ({ repo, path }, tool) => run(tool.sessionId, repo, async scope => {
      if (!scope.files.includes(path)) throw Error();
      const base = await api(scope, { contents: "read" });
      const { files } = await sources(base, scope, [path], false);
      const content = await readBlob(ctx, base, files[0].sha);
      return { path, content, sha: scope.sha };
    }),
  })];
  const writable = grants.filter(g => g.draft);
  if (writable.length) tools.push(defineTool({
    name: "github_draft",
    description: `Open a draft PR from an isolated fork. Supply complete replacement text for approved files only. Available: ${writable.map(g => g.repo).join(", ")}`,
    parameters: z.strictObject({ repo: Repo, files: z.array(SourceFile).min(1).max(8) }),
    execute: ({ repo, files }, tool) => run(tool.sessionId, repo, scope => propose(ctx, api, scope, files)),
  }));
  return tools;
}
