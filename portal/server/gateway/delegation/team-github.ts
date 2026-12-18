import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { installation, type GitFetch } from "./git.ts";
import { organizationRepo, type Target } from "./team-repos.ts";
import type { Delegation } from "./types.ts";

// Keep the selection gh requested (including --json fields), not arbitrary
// operations. The selection cannot close the PR or add a second root.
function fields(selection: string) {
  if (!/^[\w .:(){}]+$/.test(selection)) throw Error();
  let depth = 0;
  for (const c of selection) {
    if (c === "{" && ++depth > 20) throw Error();
    if (c === "}" && --depth < 0) throw Error();
  }
  if (depth) throw Error();
  // gh requests the enclosing workflow name. Don't grant Actions access for that label.
  return selection.replaceAll("checkSuite{workflowRun{workflow{name}}}", "");
}

const single = "query PullRequestByNumber($owner: String! $repo: String! $pr_number: Int!) { repository(owner: $owner name: $repo) { pullRequest(number: $pr_number) {";
const list = `query PullRequestList($owner:String!, $repo:String!, $limit:Int!, $endCursor:String,
  $baseBranch:String, $headBranch:String, $state:[PullRequestState!] = OPEN) {
  repository(owner:$owner, name:$repo) {
    pullRequests(states:$state, baseRefName:$baseBranch, headRefName:$headBranch,
      first:$limit, after:$endCursor, orderBy:{field:CREATED_AT, direction:DESC}) {
      totalCount nodes { ...pr } pageInfo { hasNextPage endCursor }
    }
  }
}`;
function graphRead(document: unknown) {
  const { query, variables } = z.object({ query: z.string().max(16_384), variables: z.unknown() }).parse(document);
  const compact = query.replace(/[\s,]+/g, " ").trim();
  const repo = { owner: z.string(), repo: z.string() };
  if (compact.startsWith(single) && compact.endsWith("} } }")) {
    const args = z.object({ ...repo, pr_number: z.int().positive() }).parse(variables);
    const selection = fields(compact.slice(single.length, -5));
    return { repo: `${args.owner}/${args.repo}`, body: JSON.stringify({ query: `${single}${selection}} } }`, variables: args }) };
  }
  const fragment = /^fragment pr on PullRequest\{(.+)\} query PullRequestList\(/.exec(compact);
  if (fragment) {
    const args = z.object({ ...repo, limit: z.int().positive().max(100), endCursor: z.string().nullish(),
      baseBranch: z.string().nullish(), headBranch: z.string().nullish(), state: z.array(z.string()).optional(),
    }).parse(variables);
    return { repo: `${args.owner}/${args.repo}`, body: JSON.stringify({ query: `fragment pr on PullRequest{${fields(fragment[1]!)}} ${list}`, variables: args }) };
  }
  if (!compact.startsWith("query PullRequestProjectItems(")) throw Error();
  const args = z.object({ owner: z.string(), name: z.string(), number: z.int().positive(), endCursor: z.string().nullable() }).parse(variables);
  const projects = `query($owner:String!, $name:String!, $number:Int!, $endCursor:String) {
    repository(owner:$owner, name:$name) { pullRequest(number:$number) {
      projectItems(first:100, after:$endCursor) { totalCount nodes { id project { id title }
        status:fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId name } }
      } pageInfo { hasNextPage endCursor } }
    } }
  }`;
  return { repo: `${args.owner}/${args.name}`, body: JSON.stringify({ query: projects, variables: args }) };
}

type Read = { repo: string; path: string; accept?: string; body?: string | ArrayBuffer; git?: boolean };
async function readRoute(input: Request): Promise<Read> {
  const { pathname, search, searchParams } = new URL(input.url);
  const method = input.method;
  if (pathname === "/graphql" && method === "POST") {
    return { path: pathname, ...graphRead(await input.json()) };
  }
  const rest = /^\/repos\/([^/]+\/[^/]+)(\/pulls(?:\/[1-9]\d*(?:\/(?:files|commits|reviews|comments))?)?)?$/.exec(pathname);
  if (rest && method === "GET") {
    const params = new URLSearchParams();
    for (const [key, value] of searchParams) {
      if (!/^(page|per_page|state|sort|direction|base|head)$/.test(key) || !/^[\w.:/-]{1,160}$/.test(value)) throw Error();
      params.set(key, value);
    }
    const accept = /application\/vnd\.github\.(?:v3\.)?(diff|patch)\b/.exec(input.headers.get("accept") ?? "");
    return { repo: rest[1]!, path: pathname + (params.size ? `?${params}` : ""), accept: accept?.[0] };
  }
  const git = /^\/([^/]+\/[^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack)$/.exec(pathname);
  if (git && ((method === "GET" && git[2] === "info/refs" && search === "?service=git-upload-pack") ||
      (method === "POST" && git[2] === "git-upload-pack" && !search))) {
    return { repo: git[1]!, path: pathname + search, git: true, body: method === "POST" ? await input.arrayBuffer() : undefined };
  }
  throw Error();
}

// The guest never receives an installation token or supplies an upstream host, auth or write route.
export function teamGithub(ctx: Delegation, config: AppConfig, request: GitFetch = fetch) {
  const slack = config.slack;
  const tokens = new Map<Target, Promise<string>>();
  async function authorize(target: Target) {
    const { token, api } = await installation(ctx, request, target, target, { contents: "read", pull_requests: "read", checks: "read" });
    organizationRepo(target).parse(await api(""));
    return token;
  }
  return async (input: Request) => {
    if (!ctx.teamWorkspace || !ctx.sessionId || !ctx.requester || !ctx.eventId || !slack?.default_profile) throw Error();
    await ctx.check();
    const { repo, path, git, accept, body } = await readRoute(input);
    const target = slack.team_repos?.find(t => t.team === slack.default_profile?.team && t.repo.toLowerCase() === repo.toLowerCase());
    if (!target) throw Error();
    const pending = tokens.get(target) ?? authorize(target);
    tokens.set(target, pending);
    const token = await pending;
    await ctx.check();
    const headers = new Headers({ "User-Agent": "nako", Authorization: `Bearer ${token}` });
    if (git) {
      headers.set("Authorization", `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`);
      if (input.headers.get("git-protocol") === "version=2") headers.set("Git-Protocol", "version=2");
      if (body) headers.set("Content-Type", "application/x-git-upload-pack-request");
    } else {
      if (body) headers.set("Content-Type", "application/json");
      if (accept) headers.set("Accept", accept);
    }
    const response = await request(`https://${git ? "github.com" : "api.github.com"}${path}`, {
      headers, method: input.method, body, redirect: "error", signal: AbortSignal.any([input.signal, AbortSignal.timeout(180_000)]),
    });
    if (response.status !== 200) { await response.body?.cancel(); throw Error(); }
    await ctx.check();
    const safe = new Headers();
    for (const key of ["content-type", "link"]) {
      const value = response.headers.get(key);
      if (value) safe.set(key, value);
    }
    return new Response(response.body, { headers: safe });
  };
}
