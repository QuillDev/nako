/**
 * The shared parity cases. prs.test.ts writes them to cases.json for the Python driver and runs the
 * same list through the Bun port. Everything here is made up: example-org repos, alice/bob/carol,
 * review-bot, *.example.test hosts.
 *
 * "$NAME" strings stand for prs.py query constants; "$PATH:file" for a fixture file in the work dir.
 */

export const NOW = 1_764_600_000.5;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Case = { name: string; fn: string; args?: Json[]; gh?: Json[] } & Record<string, Json | undefined>;

const REPO = "example-org/widgets";
const API = "example-org/api";

/** A tracker PR row shaped like prs.normalize_pr output (mirrors tests/test_prs.py `_pr`). */
export function pr(number: number, o: Record<string, Json> = {}): Record<string, Json> {
  const repo = (o.repo as string) ?? REPO;
  const item: Record<string, Json> = {
    key: `${repo}#${number}`,
    repo,
    number,
    title: (o.title as string) ?? `PR ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    body: (o.body as string) ?? "",
    author: (o.author as string) ?? "alice",
    draft: (o.draft as boolean) ?? false,
    created_at: "2026-11-26T00:00:00Z",
    updated_at: (o.updated_at as string) ?? "2026-11-27T12:00:00Z",
    trunk: (o.trunk as string) ?? "develop",
    base: (o.base as string) ?? "develop",
    head: (o.head as string) ?? `feat/pr-${number}`,
    base_oid: "aaa0001",
    head_oid: `head${String(number).padStart(4, "0")}`,
    last_commit_at: "2026-11-27T11:00:00Z",
    mergeable: (o.mergeable as string) ?? "MERGEABLE",
    merge_state: (o.merge_state as string) ?? "CLEAN",
    review_decision: "",
    additions: 10,
    deletions: 2,
    changed_files: 1,
    review_requested: (o.review_requested as Json[]) ?? [],
    source: (o.source as string) ?? "mine",
    checks: (o.checks as Json[]) ?? [{ name: "test:pure", state: "pass", url: "" }],
    reviews: (o.reviews as Json[]) ?? [],
    threads: (o.threads as Json[]) ?? [],
    base_changes: (o.base_changes as Json[]) ?? [],
    ahead_by: 1,
    behind_by: (o.behind_by as number) ?? 0,
  };
  if (o.contains_merged_parent) item.contains_merged_parent = o.contains_merged_parent;
  if (o.owner_session) item.link = { owner: { session: o.owner_session, title: `Chat ${number}`, source: "portal", archived: false } };
  if (o.rollup_state !== undefined) item.rollup_state = o.rollup_state;
  return item;
}

const review = (author: string, state: string, at: string, commit: string, body = ""): Json => ({ author, state, at, commit, body });
const check = (name: string, state: string, url = ""): Json => ({ name, state, url });
const thread = (author: string, resolved = false): Json => ({ resolved, author, path: "src/a.ts", line: 10, body: "fix this" });

/** A GraphQL PullRequest node shaped like PR_FIELDS returns. */
export function node(number: number, o: Record<string, Json> = {}): Record<string, Json> {
  const repo = (o.repo as string) ?? REPO;
  const head = `head${String(number).padStart(4, "0")}`;
  return {
    id: (o.id as string) ?? `PR_${number}`,
    number,
    title: (o.title as string) ?? `PR ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    isDraft: (o.isDraft as boolean) ?? false,
    updatedAt: (o.updatedAt as string) ?? "2026-11-27T12:00:00Z",
    body: (o.body as string) ?? "",
    baseRefName: (o.baseRefName as string) ?? "develop",
    headRefName: (o.headRefName as string) ?? `feat/pr-${number}`,
    baseRefOid: "aaa0001",
    headRefOid: (o.headRefOid as string) ?? head,
    baseRef: { target: { oid: (o.baseOid as string) ?? "aaa0001" } },
    mergeable: (o.mergeable as string) ?? "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    author: { login: (o.author as string) ?? "alice" },
    repository: { nameWithOwner: repo, defaultBranchRef: { name: "develop" } },
    reviewRequests: { nodes: (o.reviewRequests as Json[]) ?? [] },
    commits: {
      nodes: [{ commit: { oid: head, statusCheckRollup: { state: (o.rollup as string) ?? "SUCCESS", contexts: { nodes: (o.contexts as Json[]) ?? [] } } } }],
    },
    reviews: { nodes: (o.reviews as Json[]) ?? [] },
    reviewThreads: { nodes: (o.threads as Json[]) ?? [] },
    timelineItems: { nodes: (o.timeline as Json[]) ?? [] },
  };
}

function indexNode(number: number, o: Record<string, Json> = {}): Json {
  const repo = (o.repo as string) ?? REPO;
  const head = (o.headRefOid as string) ?? `head${String(number).padStart(4, "0")}`;
  return {
    id: `PR_${number}`,
    number,
    updatedAt: (o.updatedAt as string) ?? "2026-11-27T12:00:00Z",
    isDraft: false,
    headRefOid: head,
    baseRefName: (o.baseRefName as string) ?? "develop",
    baseRef: { target: { oid: (o.baseOid as string) ?? "aaa0001" } },
    repository: { nameWithOwner: repo },
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: (o.rollup as string) ?? "SUCCESS" } } }] },
  };
}

const ok = (data: Json, when: string[]): Json => ({ when, reply: { stdout: JSON.stringify({ data }), code: 0 } });
const rl = (cost: number, remaining: number): Json => ({ cost, remaining, limit: 5000, resetAt: "2026-12-01T16:00:00Z" });
const etagReply = (status: number, etag: string): Json => ({ stdout: `HTTP/2.0 ${status} Not Modified\r\nEtag: ${etag}\r\nX-Other: 1\r\n\r\n{}`, code: 0 });

// --- helper cases ---

const refs: Case[] = [
  "example-org/widgets#4921",
  "https://github.com/example-org/widgets/pull/196",
  "see https://github.com/example-org/widgets/pull/196/files please",
  "  example-org/widgets#7\n",
  "example-org/widgets#7\n",
  "example-org/widgets#7\n\n",
  "example-org/widgets#0",
  "example-org/widgets#007",
  "example-org/widgets#١٢",
  "github.com/example-org/widgets/pull/٣",
  "not-a-pr",
  "",
  "-bad/repo#1",
  "example-org/..#1",
  "example-org/a..b#1",
  "ex_ample/widgets#1",
  "example-org/wid gets#1",
  "éxample/widgets#1",
  "example-org/widgets#" + "9".repeat(30),
  "example-org/widgets#" + "1".repeat(4301),
].map((v, i) => ({ name: `parse_pr_ref text ${i}`, fn: "parse_pr_ref", args: [v] }));
const refDicts: Json[] = [
  { repo: "example-org/wms", number: 744 },
  { repo: " example-org/wms ", number: "744" },
  { repo: "example-org/wms", number: " 12 " },
  { repo: "example-org/wms", number: "1_000" },
  { repo: "example-org/wms", number: 0 },
  { repo: "example-org/wms", number: -3 },
  { repo: "example-org/wms", number: true },
  { repo: "example-org/wms", number: 1.9 },
  { repo: "example-org/wms", number: "x" },
  { repo: "example-org/wms", number: [1] },
  { repo: "example-org/wms", number: null },
  { repo: "../etc", number: 1 },
  { pr: "example-org/api#5" },
  { url: "https://github.com/example-org/api/pull/9" },
  { url: "https://example.test/nope" },
  { repo: "", pr: "", url: "" },
  {},
  { repo: 5, number: 1 },
  { pr: ["example-org/api#5"] },
];
refDicts.forEach((v, i) => refs.push({ name: `parse_pr_ref dict ${i}`, fn: "parse_pr_ref", args: [v] }));
refs.push({ name: "parse_pr_ref none", fn: "parse_pr_ref", args: [null] });
refs.push({ name: "parse_pr_ref number", fn: "parse_pr_ref", args: [42] });
refs.push({ name: "validated_ref keeps canonical url", fn: "validated_ref", args: ["example-org/api", 3, "https://github.com/other/x/pull/9"] });

const readOnly: Json[][] = [
  ["api", "graphql", "-f", "query=query{ viewer{ login } }"],
  ["api", "-X", "GET", "repos/a/b/pulls"],
  ["api", "-X", "get", "repos/a/b/pulls", "-f", "state=open"],
  ["api", "--method", "GET", "repos/a/b/pulls", "-F", "per_page=1"],
  ["api", "--method=get", "repos/a/b/pulls"],
  ["api", "repos/a/b/pulls"],
  ["api", "graphql", "-f", "query=query{ mutationLog }"],
  // refusals, one per verb and shape
  ["pr", "merge", "12"],
  ["pr", "comment", "12", "--body", "hi"],
  ["repo", "delete", "example-org/widgets"],
  [],
  ["API", "repos/a/b"],
  ["api", "-X", "POST", "repos/a/b/issues/1/comments"],
  ["api", "-X", "PUT", "repos/a/b/pulls/1/merge"],
  ["api", "-X", "PATCH", "repos/a/b/pulls/1"],
  ["api", "-X", "DELETE", "repos/a/b/git/refs/heads/x"],
  ["api", "--method", "POST", "repos/a/b/issues"],
  ["api", "--method=PATCH", "repos/a/b/pulls/1"],
  ["api", "--method=", "repos/a/b/pulls/1"],
  ["api", "repos/a/b/pulls/1", "-X"],
  ["api", "repos/a/b/pulls/1", "-f", "title=oops"],
  ["api", "repos/a/b/pulls/1", "-F", "draft=true"],
  ["api", "repos/a/b/pulls/1", "--field", "title=oops"],
  ["api", "repos/a/b/pulls/1", "--raw-field", "title=oops"],
  ["api", "repos/a/b/pulls/1", "--input", "body.json"],
  ["api", "graphql", "-f", "query=mutation { addComment(input: {}) { clientMutationId } }"],
  ["api", "graphql", "-f", "query=query{x}", "-f", "op=mutation"],
  ["api", "-X", "GET", "-X", "POST", "repos/a/b"],
  ["api", "-X", 5],
  ["api", 7],
  ["api", "-X", "GET"],
  ["api", "-f"],
];
const readOnlyCases: Case[] = readOnly.map((args, i) => ({ name: `check_read_only ${i}`, fn: "check_read_only", args: [args] }));

const misc: Case[] = [
  ...[null, "", "alice", "pullfrog", "pullfrog[bot]", "PullFrog", "review-bot[bot]", "dependabot[bot]", "pullfroggy", "bob"].flatMap(login => [
    { name: `is_bot ${login}`, fn: "is_bot", args: [login] },
    { name: `is_pullfrog ${login}`, fn: "is_pullfrog", args: [login] },
  ]),
  { name: "is_pullfrog wrong type", fn: "is_pullfrog", args: [5] },
  ...[
    { __typename: "StatusContext", state: "SUCCESS" },
    { __typename: "StatusContext", state: "ERROR" },
    { __typename: "StatusContext", state: "PENDING" },
    { __typename: "StatusContext" },
    { status: "IN_PROGRESS", conclusion: "SUCCESS" },
    ...["SUCCESS", "NEUTRAL", "SKIPPED", "FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "WEIRD", null].map(c => ({ status: "COMPLETED", conclusion: c })),
    {},
  ].map((n, i) => ({ name: `check_bucket ${i}`, fn: "check_bucket", args: [n as Json] })),
  ...[
    null, "", "2026-11-27T12:00:00Z", "2026-11-27T12:00:00+05:30", "2026-11-27T12:00:00.123456Z", "2026-11-27T12:00:00.1234567Z",
    "2026-11-27", "2026-11-27T12:00", "2026-07-04T12:00:00", "2026-03-08T02:30:00", "2026-11-01T01:30:00", "20261127T120000Z",
    "2026-W48-5T08:00Z", "2026-11-27T24:00:00Z", "2026-11-27T12:00:00Z+", "not a date", "2026-02-30T00:00:00Z", "0000-01-01",
    "2026-11-27T12:00:00-00:00", "2026-11-27T12:00:00+23:59", "2026-11-27T12:00:00,5Z", "9999-12-31T23:59:59-05:00", "2026-11-27 12:00:00Z",
  ].map((v, i) => ({ name: `parse_iso_ts ${i}`, fn: "parse_iso_ts", args: [v] })),
  ...[null, "", "API rate limit exceeded for user", "You have exceeded a secondary rate limit", "HTTP 403: Forbidden", "http 429", "Abuse Detection", "network down", "RATE LIMIT"].map((v, i) => ({
    name: `is_rate_limit_error ${i}`,
    fn: "is_rate_limit_error",
    args: [v],
  })),
  { name: "is_rate_limit_error wrong type", fn: "is_rate_limit_error", args: [404] },
  { name: "merge_rate_limit none sample", fn: "merge_rate_limit", args: [{ points_used: 3 }, null] },
  { name: "merge_rate_limit first", fn: "merge_rate_limit", args: [null, rl(2, 4800)] },
  { name: "merge_rate_limit adds", fn: "merge_rate_limit", args: [{ remaining: 1, points_used: 3 }, rl(1, 4799)] },
  { name: "merge_rate_limit points_used wins", fn: "merge_rate_limit", args: [null, { points_used: 7, cost: 2 }] },
  { name: "merge_rate_limit string cost", fn: "merge_rate_limit", args: [null, { cost: "4" }] },
  { name: "merge_rate_limit bad cost", fn: "merge_rate_limit", args: [null, { cost: "x" }] },
  { name: "merge_rate_limit empty cur", fn: "merge_rate_limit", args: [{}, { cost: 1 }] },
  { name: "index_entry full", fn: "index_entry", args: [indexNode(10), "mine"] },
  { name: "index_entry none", fn: "index_entry", args: [null, "mine"] },
  { name: "index_entry no number", fn: "index_entry", args: [{ repository: { nameWithOwner: REPO } }, "mine"] },
  { name: "index_entry bare", fn: "index_entry", args: [{ number: 3, repository: { nameWithOwner: REPO }, commits: { nodes: [] } }, "rev"] },
  { name: "index_entry repo without name", fn: "index_entry", args: [{ number: 3, repository: { x: 1 } }, "mine"] },
  ...["withhold approval", "Not Approving yet", "APPROVAL WITHHELD", "looks good", ""].map((b, i) => ({ name: `withholds ${i}`, fn: "withholds", args: [b] })),
  { name: "withholds none", fn: "withholds", args: [null] },
];

const prev = pr(10, { rollup_state: "SUCCESS" });
const entry = (o: Record<string, Json> = {}): Json => ({
  node_id: "PR_10",
  key: `${REPO}#10`,
  repo: REPO,
  number: 10,
  updated_at: "2026-11-27T12:00:00Z",
  draft: false,
  head_oid: "head0010",
  base: "develop",
  base_oid: "aaa0001",
  rollup_state: "SUCCESS",
  source: "mine",
  ...o,
});
const rehydrate: Case[] = [
  [null, entry()],
  [prev, entry()],
  [prev, entry({ updated_at: "2026-11-28T00:00:00Z" })],
  [prev, entry({ draft: true })],
  [prev, entry({ head_oid: "other" })],
  [prev, entry({ base: "main" })],
  [prev, entry({ base: "" })],
  [prev, entry({ rollup_state: "FAILURE" })],
  [{ ...prev, index_rollup_state: "FAILURE" }, entry()],
  [{ ...prev, mergeable: "UNKNOWN" }, entry()],
  [{ ...prev, mergeable: null }, entry()],
  [{ ...prev, checks: [check("ci", "pending")] }, entry()],
  [prev, entry({ base_oid: "bbb0002" })],
  [prev, entry({ base_oid: "bbb0002", updated_at: "2026-10-01T00:00:00Z" })],
  [{ ...prev, mergeable: "CONFLICTING" }, entry({ base_oid: "bbb0002" })],
  [prev, entry({ base_oid: "bbb0002", source: "review_requested" })],
  [prev, entry({ base_oid: "bbb0002", updated_at: "garbage" })],
  [{}, entry()],
].map(([p, e], i) => ({ name: `needs_rehydrate ${i}`, fn: "needs_rehydrate", args: [p as Json, e as Json, NOW] }));
for (const [label, at] of [["exactly 14 days", "2025-11-17T14:40:00.500Z"], ["13.5 days", "2025-11-18T02:40:00.500Z"], ["14 days and a second", "2025-11-17T14:39:59.500Z"]]) {
  rehydrate.push({ name: `needs_rehydrate base moved ${label} ago`, fn: "needs_rehydrate", args: [{ ...prev, updated_at: at }, entry({ base_oid: "bbb0002", updated_at: at }), NOW] });
}
rehydrate.push({ name: "needs_rehydrate entry missing keys", fn: "needs_rehydrate", args: [prev, { updated_at: "2026-11-27T12:00:00Z" }, NOW] });

// --- normalize_pr ---

const contexts: Json[] = [
  { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example.test/1", completedAt: "2026-11-27T10:00:00Z" },
  { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example.test/2", completedAt: "2026-11-27T11:00:00Z" },
  { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", detailsUrl: "https://ci.example.test/3" },
  { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-11-27T09:00:00Z" },
  { __typename: "StatusContext", context: "deploy/preview", state: "SUCCESS", targetUrl: "https://preview.example.test" },
  { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" },
];
const normalizeCases: Case[] = [
  {
    name: "normalize_pr rich node",
    fn: "normalize_pr",
    args: [
      {
        ...node(42, {
          body: "Stack: https://github.com/example-org/api/pull/7 ✨ " + "x".repeat(4100),
          contexts,
          reviewRequests: [{ requestedReviewer: { login: "bob" } }, { requestedReviewer: { slug: "platform" } }, { requestedReviewer: {} }, { requestedReviewer: null }],
          reviews: [
            { author: { login: "review-bot[bot]" }, state: "COMMENTED", submittedAt: "2026-11-27T10:00:00Z", commit: { oid: "head0042" }, body: "é".repeat(450) },
            { author: null, state: "APPROVED", submittedAt: null, commit: null, body: null },
          ],
          threads: [
            { isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "bob" } }] } },
            { isResolved: true, comments: { nodes: [] } },
          ],
          timeline: [{ previousRefName: "feat/base", currentRefName: "develop", createdAt: "2026-11-26T00:00:00Z" }, { previousRefName: null }, {}],
        }),
        additions: "12",
        changedFiles: 3,
        createdAt: "2026-11-20T00:00:00Z",
      },
      "mine",
    ],
  },
  { name: "normalize_pr long thread comment", fn: "normalize_pr", args: [node(43, { threads: [{ isResolved: false, comments: { nodes: [{ author: { login: "bob" }, body: "t".repeat(300), url: "https://github.com/example-org/widgets/pull/43#c1" }] }, path: "a.ts", line: 3 }] }), "mine"] },
  { name: "normalize_pr minimal", fn: "normalize_pr", args: [{ number: 1, title: "t", url: "u", repository: { nameWithOwner: REPO } }, "review_requested"] },
  { name: "normalize_pr empty commits list", fn: "normalize_pr", args: [{ number: 1, title: "t", url: "u", repository: { nameWithOwner: REPO }, commits: { nodes: [] } }, "mine"] },
  { name: "normalize_pr commits none", fn: "normalize_pr", args: [{ number: 1, title: "t", url: "u", repository: { nameWithOwner: REPO }, commits: null }, "mine"] },
  { name: "normalize_pr no repository", fn: "normalize_pr", args: [{ number: 1, title: "t", url: "u" }, "mine"] },
  { name: "normalize_pr bad additions", fn: "normalize_pr", args: [{ number: 1, title: "t", url: "u", repository: { nameWithOwner: REPO }, additions: "lots" }, "mine"] },
  { name: "normalize_pr contexts wrong type", fn: "normalize_pr", args: [{ number: 1, title: "t", url: "u", repository: { nameWithOwner: REPO }, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [5] } } } }] } }, "mine"] },
  {
    name: "normalize_pr mixed completedAt types",
    fn: "normalize_pr",
    args: [{ ...node(2, { contexts: [{ name: "a", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026" }, { name: "a", status: "COMPLETED", conclusion: "SUCCESS", completedAt: 5 }] }) }, "mine"],
  },
];

// --- stacks and evaluation ---

const parent = pr(4742, { head: "stack-parent", reviews: [review("pullfrog[bot]", "APPROVED", "2026-11-27T12:00:00Z", "head4742")], owner_session: "sess_parent" });
const child = pr(4743, { head: "stack-child", base: "stack-parent", behind_by: 2, owner_session: "sess_child" });
const ciRed = pr(5001, { checks: [check("test:pure", "fail", "https://ci.example.test/1"), check("lint", "fail"), check("e2e", "fail"), check("types", "fail")], owner_session: "sess_red" });
const pfChanges = pr(5002, {
  reviews: [review("pullfrog[bot]", "CHANGES_REQUESTED", "2026-11-27T12:00:00Z", "head5002")],
  threads: [thread("pullfrog[bot]")],
  owner_session: "sess_pf",
});
const coworker = pr(5003, { author: "bob", source: "review_requested", review_requested: ["alice"] });
const draft = pr(5004, { draft: true });

const stacksCases: Case[] = [
  { name: "build_stacks empty", fn: "build_stacks", args: [[], []] },
  { name: "build_stacks pytest set", fn: "build_stacks", args: [[parent, child, ciRed, pfChanges, coworker, draft], []] },
  {
    name: "build_stacks four deep with a branch",
    fn: "build_stacks",
    args: [
      [
        pr(13, { head: "s4", base: "s3" }),
        pr(11, { head: "s2", base: "s1" }),
        pr(10, { head: "s1" }),
        pr(12, { head: "s3", base: "s2" }),
        pr(14, { head: "s2b", base: "s1" }),
      ],
      [],
    ],
  },
  {
    name: "build_stacks merged parent and cross repo pair",
    fn: "build_stacks",
    args: [
      [
        pr(20, { base: "old-parent", body: "pairs with https://github.com/example-org/api/pull/3 and https://github.com/example-org/widgets/pull/20" }),
        pr(3, { repo: API, body: "" }),
        pr(21, { base: "develop", base_changes: [{ from: "gone", to: "develop", at: "2026-11-25T00:00:00Z" }], contains_merged_parent: { [`${REPO}#9`]: true } }),
        pr(22, { base: "self-head", head: "self-head" }),
      ],
      [
        { key: `${REPO}#8`, repo: REPO, number: 8, url: "u8", head: "old-parent", merged_at: "2026-11-20T00:00:00Z", squash: true },
        { key: `${REPO}#9`, repo: REPO, number: 9, url: "u9", head: "gone", merged_at: "2026-11-21T00:00:00Z" },
        { key: `${REPO}#7`, repo: REPO, number: 7, url: "u7", head: "old-parent", merged_at: "2026-11-19T00:00:00Z" },
      ],
    ],
  },
  { name: "merged_parent_candidates trunk skipped", fn: "merged_parent_candidates", args: [[pr(30, { base: "develop" })], [{ repo: REPO, number: 5, head: "develop", url: "u" }]] },
  { name: "build_stacks duplicate keys", fn: "build_stacks", args: [[pr(40), pr(40, { title: "again" })], []] },
  { name: "build_stacks missing base", fn: "build_stacks", args: [[{ key: "k", repo: REPO, head: "h" }], []] },
  { name: "build_stacks body wrong type", fn: "build_stacks", args: [[{ ...pr(41), body: 5 }], []] },
  { name: "build_stacks list repo", fn: "build_stacks", args: [[{ ...pr(42), repo: ["x"] }], []] },
];

const rel0 = { parent: null, children: [], pairs: [], merged_parent: null };
const evalCases: Case[] = [];
const evalScenarios: Array<[string, Json, Json]> = [
  ["ready", pr(1), rel0],
  ["needs review direct", coworker, rel0],
  ["needs review via team", pr(2, { author: "bob", source: "review_requested" }), rel0],
  ["review requested draft", pr(3, { author: "bob", source: "review_requested", draft: true }), rel0],
  ["merged parent not retargeted", pr(4), { ...rel0, merged_parent: { key: `${REPO}#1`, retargeted: false, carries_old_commits: null } }],
  ["merged parent retargeted carries", pr(5), { ...rel0, merged_parent: { key: `${REPO}#1`, retargeted: true, carries_old_commits: true } }],
  ["merged parent retargeted clean", pr(6), { ...rel0, merged_parent: { key: `${REPO}#1`, retargeted: true, carries_old_commits: false } }],
  ["conflicting", pr(7, { mergeable: "CONFLICTING" }), rel0],
  ["behind parent", child, { ...rel0, parent: `${REPO}#4742` }],
  ["ci red", ciRed, rel0],
  ["ci red meta only", pr(8, { checks: [check("Pullfrog", "fail"), check("vercel", "fail")] }), rel0],
  ["pullfrog changes", pfChanges, rel0],
  ["pullfrog threads only", pr(9, { reviews: [review("pullfrog[bot]", "APPROVED", "2026-11-27T12:00:00Z", "head0009")], threads: [thread("pullfrog[bot]"), thread("bob")] }), rel0],
  [
    "changes then approved by human",
    pr(10, { reviews: [review("bob", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "x"), review("bob", "APPROVED", "2026-11-27T00:00:00Z", "y"), review("carol", "COMMENTED", "2026-11-27T00:00:00Z", "y")] }),
    rel0,
  ],
  [
    "approved then changes requested by human",
    pr(11, { reviews: [review("carol", "CHANGES_REQUESTED", "2026-11-28T00:00:00Z", "x"), review("bob", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "x"), review("carol", "APPROVED", "2026-11-27T00:00:00Z", "y")] }),
    rel0,
  ],
  ["bot changes ignored", pr(12, { reviews: [review("review-bot[bot]", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "x"), review("alice", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "x")] }), rel0],
  ["draft", draft, rel0],
  ["ci pending", pr(13, { checks: [check("a", "pending"), check("b", "pass"), check("c", "skip")] }), rel0],
  ["no checks", pr(14, { checks: [] }), rel0],
  ["pullfrog awaiting", pr(15, { reviews: [review("pullfrog[bot]", "COMMENTED", "2026-11-27T00:00:00Z", "head0015")] }), rel0],
  ["pullfrog withheld after approval", pr(16, { reviews: [review("pullfrog[bot]", "APPROVED", "2026-11-27T00:00:00Z", "head0016"), review("pullfrog[bot]", "COMMENTED", "2026-11-27T01:00:00Z", "head0016", "Approval withheld")] }), rel0],
  ["pullfrog running", pr(17, { checks: [check("test", "pass"), check("pullfrog", "pending")] }), rel0],
  ["pullfrog approved old head", pr(18, { reviews: [review("pullfrog[bot]", "APPROVED", "2026-11-27T00:00:00Z", "old")] }), rel0],
  ["waiting on parent", pr(19), { ...rel0, parent: `${REPO}#1` }],
  ["base not trunk + blocked", pr(20, { base: "release", merge_state: "BLOCKED" }), rel0],
  ["merge state dirty", pr(21, { merge_state: "DIRTY" }), rel0],
  ["merge state none", { ...pr(22), merge_state: null }, rel0],
  ["unicode author case", pr(23, { author: "ΑΣ" }), rel0],
];
for (const [name, p, r] of evalScenarios) {
  const uses = /pullfrog/.test(name);
  evalCases.push({ name: `evaluate_pr ${name}`, fn: "evaluate_pr", args: [p, r, "alice", uses] });
  evalCases.push({ name: `quick_actions ${name}`, fn: "quick_actions", args: [p, r, "alice", uses] });
}
evalCases.push({ name: "evaluate_pr viewer case-insensitive", fn: "evaluate_pr", args: [pr(30, { author: "Alice" }), rel0, "ALICE", false] });
evalCases.push({ name: "evaluate_pr viewer is ΑΣ", fn: "evaluate_pr", args: [pr(31, { author: "ας" }), rel0, "ΑΣ", false] });
evalCases.push({ name: "evaluate_pr viewer none", fn: "evaluate_pr", args: [pr(32), rel0, null, false] });
evalCases.push({ name: "evaluate_pr reviews wrong type", fn: "evaluate_pr", args: [{ ...pr(33), reviews: 5 }, rel0, "alice", false] });
evalCases.push({ name: "evaluate_pr mixed review times", fn: "evaluate_pr", args: [pr(34, { reviews: [review("bob", "APPROVED", "x", "y"), { author: "carol", state: "APPROVED", at: 5 }] }), rel0, "alice", false] });
evalCases.push({
  name: "review_summary latest pullfrog verdict wins",
  fn: "review_summary",
  args: [pr(36, { reviews: [review("pullfrog[bot]", "APPROVED", "2026-11-26T00:00:00Z", "old"), review("pullfrog[bot]", "CHANGES_REQUESTED", "2026-11-27T00:00:00Z", "old")] }), "alice", true],
});
evalCases.push({
  name: "review_summary humans listed in name order",
  fn: "review_summary",
  args: [pr(37, { reviews: [review("carol", "APPROVED", "2026-11-26T00:00:00Z", "x"), review("bob", "APPROVED", "2026-11-27T00:00:00Z", "x"), review("dave", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "x"), review("ann", "CHANGES_REQUESTED", "2026-11-27T00:00:00Z", "x")] }), "alice", false],
});
evalCases.push({ name: "quick_actions one human thread on a ready PR", fn: "quick_actions", args: [pr(38, { threads: [thread("bob")] }), rel0, "alice", false] });
evalCases.push({ name: "quick_actions capped at three", fn: "quick_actions", args: [pr(39, { mergeable: "CONFLICTING", checks: [check("ci", "fail")], threads: [thread("bob")] }), { ...rel0, parent: `${REPO}#1` }, "alice", false] });
evalCases.push({ name: "ci_summary direct", fn: "ci_summary", args: [pr(35, { checks: [check("VERCEL Preview Comments", "fail"), check("x", "pending"), check("y", "fail")] })] });
evalCases.push({ name: "review_summary direct", fn: "review_summary", args: [pfChanges, "alice", true] });

// --- owners, groups ---

const ownerCases: Case[] = [
  { name: "rank_inferred_owner empty", fn: "rank_inferred_owner", args: [{}, {}, {}] },
  {
    name: "rank_inferred_owner created beats mentions",
    fn: "rank_inferred_owner",
    args: [
      {
        "chat-a": { chat: "chat-a", source: "portal", sessions: ["s-a1"], mentions: 1, created: true, last_at: 10 },
        "s-slack": { chat: "s-slack", source: "slack", sessions: ["s-slack"], mentions: 9, created: false, last_at: 50 },
      },
      { "chat-a": ["s-a2", "Fix widgets ✨", false] },
      { "s-slack": ["s-slack", "slack thread", false, 5.5] },
    ],
  },
  {
    name: "rank_inferred_owner archived loses, desktop beats slack",
    fn: "rank_inferred_owner",
    args: [
      {
        "s-1": { chat: "s-1", source: "desktop", sessions: ["s-1"], mentions: 1, created: false, last_at: 1 },
        "s-2": { chat: "s-2", source: "slack", sessions: ["s-2"], mentions: 3, created: false, last_at: 9 },
        "s-3": { chat: "s-3", source: "cli", sessions: ["s-3", "s-4"], mentions: 3, created: false, last_at: 9 },
      },
      {},
      { "s-1": ["s-1", "desk", true, 1], "s-3": ["s-3", "old", false, 1], "s-4": ["s-4", "new", false, 2] },
    ],
  },
  {
    name: "rank_inferred_owner activity tie keeps the first session",
    fn: "rank_inferred_owner",
    args: [{ x: { chat: "x", source: "cli", sessions: ["s-3", "s-4"], mentions: 1, created: false, last_at: 0 } }, {}, { "s-3": ["s-3", "first", false, 2], "s-4": ["s-4", "second", false, 2] }],
  },
  { name: "rank_inferred_owner unknown session", fn: "rank_inferred_owner", args: [{ x: { chat: "x", source: "tui", sessions: ["ghost"], mentions: 1, created: false, last_at: 0 } }, {}, {}] },
  { name: "rank_inferred_owner bad tuple", fn: "rank_inferred_owner", args: [{ x: { chat: "c", source: "portal", sessions: ["s"], mentions: 1, created: false, last_at: 0 } }, { c: ["s", "t"] }, {}] },
  { name: "attach_group_lead none", fn: "attach_group_lead", args: [null, {}, { c: { lead_session: "L" } }] },
  { name: "attach_group_lead not portal", fn: "attach_group_lead", args: [{ session: "s", source: "slack" }, {}, { c: { lead_session: "L" } }] },
  { name: "attach_group_lead by chat", fn: "attach_group_lead", args: [{ session: "s", source: "portal", title: "t" }, { s: ["t", false, "chat-s"], L: ["Lead ✨", true, "chat-L"] }, { "chat-s": { name: "rent", lead_session: "L" } }] },
  { name: "attach_group_lead by session fallback", fn: "attach_group_lead", args: [{ session: "s", source: "portal" }, {}, { s: { name: null, lead_session: "L" } }] },
  { name: "attach_group_lead no lead", fn: "attach_group_lead", args: [{ session: "s", source: "portal" }, { s: ["t", false, "c"] }, { c: { name: "g", lead_session: null } }] },
  { name: "attach_group_lead empty groups", fn: "attach_group_lead", args: [{ session: "s", source: "portal" }, {}, {}] },
];

// --- whole views ---

const leadGroups = { "chat-worker": { id: 1, name: "monthly rent", color: "red", goal: "", lead_session: "lead-sess" }, "chat-lead": { id: 1, name: "monthly rent", color: "red", goal: "", lead_session: "lead-sess" } };
const titles = {
  "lead-sess": ["Monthly Rent Lead", false, "chat-lead"],
  "worker-sess": ["PR worker", true, "chat-worker"],
  "solo-sess": ["Standalone chat", false, "chat-solo"],
  "sess_parent": ["Parent chat", false],
};
const link = (session: string, number: number, o: Record<string, Json> = {}): Json => ({
  session,
  repo: (o.repo as string) ?? REPO,
  number,
  url: `https://github.com/${(o.repo as string) ?? REPO}/pull/${number}`,
  title: (o.title as string) ?? "",
  branch: (o.branch as string) ?? "",
  base: (o.base as string) ?? "",
  state: (o.state as string) ?? "open",
  linked_at: (o.linked_at as number) ?? 100.25,
});

const viewCases: Case[] = [
  { name: "view empty", fn: "assemble_view", args: [{ viewer: "alice", taken_at: 1_764_590_000.25 }, {}] },
  { name: "view empty no taken_at", fn: "assemble_view", args: [{}, { viewer: null, stale: true, refreshing: true, readonly: true, error: "boom" }] },
  { name: "view stack of 1", fn: "assemble_view", args: [{ viewer: "alice", taken_at: 1_764_590_000.25, window_days: 30, prs: [pr(1)] }, {}] },
  { name: "view pytest scenario", fn: "assemble_view", args: [{ viewer: "alice", taken_at: 1_700_000_000.5, prs: [parent, child, ciRed, pfChanges, coworker, draft] }, {}] },
  {
    name: "view stack of 4 with owners and groups",
    fn: "assemble_view",
    args: [
      {
        viewer: "alice",
        taken_at: 1_764_590_000.25,
        prs: [
          pr(10, { head: "s1", owner_session: "lead-sess" }),
          pr(11, { head: "s2", base: "s1", owner_session: "worker-sess", checks: [check("ci", "pending")] }),
          pr(12, { head: "s3", base: "s2", behind_by: 1 }),
          pr(13, { head: "s4", base: "s3", draft: true }),
        ],
        errors: ["merged example-org/widgets: boom", "second"],
      },
      { session_titles: titles, chat_groups: leadGroups, inferred_owners: { [`${REPO}#12`]: { session: "solo-sess", title: "x", source: "portal", archived: false, explicit: false }, [`${REPO}#13`]: null } },
    ],
  },
  {
    name: "view merged parent, draft, CI states, reviews",
    fn: "assemble_view",
    args: [
      {
        viewer: "alice",
        taken_at: 1_764_590_000.25,
        prs: [
          pr(20, { base: "old-parent" }),
          pr(21, { base: "develop", base_changes: [{ from: "gone", to: "develop", at: "x" }], contains_merged_parent: { [`${REPO}#9`]: false } }),
          pr(22, { draft: true, checks: [check("ci", "pass")] }),
          pr(23, { checks: [check("ci", "fail"), check("pullfrog", "pass")] }),
          pr(24, { checks: [check("ci", "pending")] }),
          pr(25, { reviews: [review("pullfrog[bot]", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "head0025"), review("pullfrog[bot]", "APPROVED", "2026-11-27T00:00:00Z", "head0025")] }),
          pr(26, { reviews: [review("bob", "CHANGES_REQUESTED", "2026-11-26T00:00:00Z", "x"), review("bob", "APPROVED", "2026-11-27T00:00:00Z", "x"), review("review-bot[bot]", "CHANGES_REQUESTED", "2026-11-28T00:00:00Z", "x")] }),
          pr(27, { author: "carol", source: "review_requested" }),
        ],
        merged: [
          { key: `${REPO}#8`, repo: REPO, number: 8, url: "https://github.com/example-org/widgets/pull/8", head: "old-parent", merged_at: "2026-11-20T00:00:00Z", squash: true },
          { key: `${REPO}#9`, repo: REPO, number: 9, url: "https://github.com/example-org/widgets/pull/9", head: "gone", merged_at: "2026-11-21T00:00:00Z" },
        ],
      },
      {},
    ],
  },
  {
    name: "view hand-attached vs inferred, merged and closed links",
    fn: "assemble_view",
    args: [
      { viewer: "alice", taken_at: 1_764_590_000.25, prs: [pr(30), pr(31), pr(32, { owner_session: "sess_parent" }), pr(33, { repo: API, body: "pair https://github.com/example-org/widgets/pull/30" })] },
      {
        explicit_links: [
          link("worker-sess", 30, { linked_at: 50 }),
          link("solo-sess", 30, { linked_at: 70 }),
          link("solo-sess", 40, { state: "merged", title: "Merged one", branch: "fix/old", base: "main" }),
          link("solo-sess", 41, { state: "closed" }),
          link("solo-sess", 42, { state: "OPEN" }),
          link("worker-sess", 43, { state: null, repo: API }),
        ],
        inferred_owners: { [`${REPO}#31`]: { session: "s-slack", title: "slack", source: "slack", archived: false, explicit: false }, [`${REPO}#30`]: { session: "nope", source: "portal" } },
        session_titles: titles,
        chat_groups: leadGroups,
        viewer: "ALICE",
      },
    ],
  },
  {
    name: "view a chat in a group with a lead",
    fn: "assemble_view",
    args: [
      { viewer: "alice", taken_at: 1_764_590_000.25, prs: [pr(5149, { head: "rent-a", base: "main" }), pr(5150, { head: "rent-b", base: "rent-a" })] },
      { explicit_links: [link("worker-sess", 5149), link("solo-sess", 5150)], session_titles: titles, chat_groups: leadGroups },
    ],
  },
  { name: "view explicit link missing session", fn: "assemble_view", args: [{ prs: [] }, { explicit_links: [{ repo: REPO, number: 1, url: "u" }] }] },
  { name: "view bad session_titles tuple", fn: "assemble_view", args: [{ prs: [pr(1)] }, { session_titles: { s: ["only"] } }] },
  { name: "view prs wrong type", fn: "assemble_view", args: [{ prs: 5 }, {}] },
  { name: "view window days text", fn: "assemble_view", args: [{ prs: [], window_days: "7" }, {}] },
];

// --- gh, graphql and collect_live against the fake gh ---

const longErr = "x".repeat(250) + "é".repeat(80) + "  \n";
const ghCases: Case[] = [
  { name: "gh_json ok", fn: "gh_json", args: [["api", "-X", "GET", "repos/example-org/widgets"]], gh: [{ when: ["repos/example-org/widgets"], reply: { stdout: '{"name":"widgets","n":12345678901234567890,"f":1.5,"u":"\\u00e9"}' } }] },
  { name: "gh_json empty stdout", fn: "gh_json", args: [["api", "-X", "GET", "empty"]], gh: [{ when: ["empty"], reply: { stdout: "" } }] },
  { name: "gh_json bad json", fn: "gh_json", args: [["api", "-X", "GET", "bad"]], gh: [{ when: ["bad"], reply: { stdout: "{\"a\": 1,}" } }] },
  { name: "gh_json failure trims stderr", fn: "gh_json", args: [["api", "-X", "GET", "fail"]], gh: [{ when: ["fail"], reply: { code: 1, stderr: longErr } }] },
  { name: "gh_json crlf output", fn: "gh_json", args: [["api", "-X", "GET", "crlf"]], gh: [{ when: ["crlf"], reply: { stdout: '{"a":\r\n"x\\r"}' } }] },
  { name: "gh_json invalid utf8", fn: "gh_json", args: [["api", "-X", "GET", "bytes"]], gh: [{ when: ["bytes"], reply: { stdout_b64: Buffer.from([0x7b, 0x7d, 0xe2, 0x82]).toString("base64") } }] },
  ...[["api", "-X", "POST", "repos/a/b/issues"], ["pr", "merge", "1"], ["api", "graphql", "-f", "query=mutation{x}"]].map((args, i) => ({
    name: `gh_json refuses before running gh ${i}`,
    fn: "gh_json",
    args: [args],
    gh: [{ when: [""], reply: { stdout: "{}" } }],
  })),
  {
    name: "graphql variables",
    fn: "graphql",
    args: ["$VIEWER_QUERY", [["ids", ["PR_1", 2, true]], ["n", 5], ["skip", null], ["s", "x y"], ["f", 1.5], ["b", false]]],
    gh: [{ when: ["viewer"], reply: { stdout: JSON.stringify({ data: { viewer: { login: "alice" } } }) } }],
  },
  { name: "graphql errors", fn: "graphql", args: ["$VIEWER_QUERY", []], gh: [{ when: ["viewer"], reply: { stdout: JSON.stringify({ errors: [{ message: "Something went wrong" }], data: null }) } }] },
  { name: "graphql errors without message", fn: "graphql", args: ["$VIEWER_QUERY", []], gh: [{ when: ["viewer"], reply: { stdout: JSON.stringify({ errors: [{}] }) } }] },
  { name: "graphql no data", fn: "graphql", args: ["$VIEWER_QUERY", []], gh: [{ when: ["viewer"], reply: { stdout: "{}" } }] },
  { name: "graphql null body", fn: "graphql", args: ["$VIEWER_QUERY", []], gh: [{ when: ["viewer"], reply: { stdout: "null" } }] },
  { name: "graphql rate limited", fn: "graphql", args: ["$VIEWER_QUERY", []], gh: [{ when: ["viewer"], reply: { code: 1, stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" } }] },
  ...([
    ["304 keeps etag", etagReply(304, 'W/"abc"')],
    ["200 new etag", { stdout: 'HTTP/2.0 200 OK\nETag: "new"\n\n[]' }],
    ["no headers", { stdout: "garbage" }],
    ["empty", { stdout: "" }],
    ["fails", { code: 1, stdout: "", stderr: "nope" }],
    ["unicode status", { stdout: "HTTP/2.0 ٣٠٤ x\r\n\r\n" }],
  ] as Array<[string, Json]>).map(([label, reply]) => ({ name: `gh_rest_conditional ${label}`, fn: "gh_rest_conditional", args: ["notifications?per_page=1", 'W/"old"'], gh: [{ when: ["notifications"], reply }] })),
  { name: "gh_rest_conditional two-part status line", fn: "gh_rest_conditional", args: ["notifications?per_page=1", null], gh: [{ when: ["notifications"], reply: { stdout: "HTTP/2.0 304\r\n\r\n" } }] },
  { name: "gh_rest_conditional no etag", fn: "gh_rest_conditional", args: ["users/alice/events?per_page=1", null], gh: [{ when: ["events"], reply: etagReply(200, '"e1"') }] },
  {
    name: "search_prs pages",
    fn: "search_prs",
    args: ["is:pr author:alice", "mine", 30],
    gh: [
      { when: ["after=C2"], reply: { stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: true, endCursor: "C3" }, nodes: Array.from({ length: 20 }, (_, k) => node(100 + k)) } } }) } },
      { when: ["after=C3"], reply: { stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node(200)] } } }) } },
      { when: ["search(query"], reply: { stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: true, endCursor: "C2" }, nodes: [node(1), null, {}, node(2)] } } }) } },
    ],
  },
  {
    name: "hydrate_nodes batches and a failed batch",
    fn: "hydrate_nodes",
    args: [Array.from({ length: 23 }, (_, i) => ({ node_id: i === 5 ? "" : `PR_${i}`, source: i % 2 ? "review_requested" : "mine", key: `k${i}` })), 20],
    gh: [
      { when: ["ids[]=PR_21"], reply: { code: 1, stderr: "HTTP 502: bad gateway" } },
      { when: ["ids[]=PR_0"], reply: { stdout: JSON.stringify({ data: { rateLimit: rl(1, 4900), nodes: [node(0, { id: "PR_0" }), node(1, { id: "PR_1" }), null, node(99, { id: "PR_unknown" }), { id: "x" }] } }) } },
    ],
  },
  {
    name: "hydrate_nodes default batch size and a long error",
    fn: "hydrate_nodes",
    args: [Array.from({ length: 21 }, (_, i) => ({ node_id: `PR_${i}`, source: "mine", key: `k${i}` }))],
    gh: [{ when: ["ids[]=PR_20"], reply: { code: 1, stderr: "e".repeat(400) } }, { when: ["ids[]=PR_0"], reply: { stdout: JSON.stringify({ data: { nodes: [node(0, { id: "PR_0" })] } }) } }],
  },
  {
    name: "search_prs default limit",
    fn: "search_prs",
    args: ["is:pr review-requested:alice", "review_requested"],
    gh: [
      { when: ["after=C2"], reply: { stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [node(300)] } } }) } },
      { when: ["search(query"], reply: { stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: true, endCursor: "C2" }, nodes: Array.from({ length: 20 }, (_, k) => node(200 + k)) } } }) } },
    ],
  },
  { name: "hydrate_nodes empty", fn: "hydrate_nodes", args: [[], 20] },
  {
    name: "merged_prs",
    fn: "merged_prs",
    args: [REPO],
    gh: [
      ok(
        {
          rateLimit: rl(1, 4000),
          repository: {
            pullRequests: {
              nodes: [
                { number: 8, title: "Old parent", url: "https://github.com/example-org/widgets/pull/8", headRefName: "old-parent", headRefOid: "o8", baseRefName: "develop", mergedAt: "2026-11-20T00:00:00Z", mergeCommit: { oid: "m8", parents: { totalCount: 1 } } },
                { number: 9, title: "Merge commit", url: "u9", headRefName: "gone", headRefOid: "o9", baseRefName: "develop", mergedAt: "2026-11-21T00:00:00Z", mergeCommit: null },
              ],
            },
          },
        },
        ["owner=example-org", "name=widgets"],
      ),
    ],
  },
  { name: "merged_prs bad repo", fn: "merged_prs", args: ["noslash"], gh: [] },
  {
    name: "check_activity_etags both 304",
    fn: "check_activity_etags",
    args: ["alice", { notifications: 'W/"n"', events: 'W/"e"' }],
    gh: [{ when: ["notifications"], reply: etagReply(304, 'W/"n"') }, { when: ["events"], reply: etagReply(304, 'W/"e"') }],
  },
  {
    name: "check_activity_etags one fails",
    fn: "check_activity_etags",
    args: ["alice", { notifications: 'W/"n"' }],
    gh: [{ when: ["notifications"], reply: { code: 0, stdout: "" } }, { when: ["events"], reply: etagReply(200, '"e2"') }],
  },
  { name: "check_activity_etags prev not dict", fn: "check_activity_etags", args: ["alice", ["x"]], gh: [{ when: ["api"], reply: etagReply(200, '"z"') }] },
];

const idx = (mine: Json[], rev: Json[] = []): Json => ({ rateLimit: rl(2, 4800), mine: { pageInfo: { hasNextPage: false }, nodes: mine }, rev: { pageInfo: { hasNextPage: false }, nodes: rev } });
const cached10 = pr(10, { title: "Cached PR 10", rollup_state: "SUCCESS" });
const cached11 = pr(11, { title: "Old PR 11", rollup_state: "SUCCESS" });
const prevSnap = { viewer: "alice", taken_at: NOW - 30, window_days: 30, prs: [cached10, cached11], merged: [], etags: { notifications: 'W/"n"', events: 'W/"e"' }, rate_limit: rl(2, 4800) };
const etag304: Json[] = [{ when: ["notifications"], reply: etagReply(304, 'W/"n"') }, { when: ["events"], reply: etagReply(304, 'W/"e"') }];
const collectCases: Case[] = [
  {
    name: "collect_live delta reuses unchanged and hydrates changed",
    fn: "collect_live",
    args: ["alice", { ...prevSnap, etags: {} }, false],
    gh: [
      ok(idx([indexNode(10), indexNode(11, { headRefOid: "head0011_new", updatedAt: "2026-11-27T12:05:00Z" })], [indexNode(10), indexNode(50, { repo: API })]), ["mine: search"]),
      ok({ rateLimit: rl(1, 4799), nodes: [node(11, { title: "Updated PR 11", headRefOid: "head0011_new", updatedAt: "2026-11-27T12:05:00Z" }), node(50, { repo: API, author: "bob" })] }, ["ids[]=PR_11"]),
      { when: ["notifications"], reply: etagReply(200, 'W/"n2"') },
      { when: ["events"], reply: etagReply(200, 'W/"e2"') },
    ],
  },
  { name: "collect_live 304 gate skips graphql", fn: "collect_live", args: ["alice", prevSnap, true], gh: etag304 },
  { name: "collect_live 304 gate skipped when CI pending", fn: "collect_live", args: ["alice", { ...prevSnap, prs: [pr(10, { checks: [check("ci", "pending")] })] }, true], gh: [...etag304, ok(idx([]), ["mine: search"])] },
  { name: "collect_live 304 gate stale cache", fn: "collect_live", args: ["alice", { ...prevSnap, indexed_at: NOW - 1000 }, true], gh: [...etag304, ok(idx([]), ["mine: search"])] },
  { name: "collect_live probe changed", fn: "collect_live", args: ["alice", prevSnap, true], gh: [{ when: ["notifications"], reply: etagReply(200, 'W/"n3"') }, { when: ["events"], reply: etagReply(304, 'W/"e"') }, ok(idx([indexNode(10)]), ["mine: search"])] },
  {
    name: "collect_live viewer lookup, stack repos, merged fetch and a failed repo",
    fn: "collect_live",
    args: [null, null, false],
    gh: [
      ok({ viewer: { login: "alice" } }, ["viewer{ login }"]),
      ok(idx([indexNode(60, { baseRefName: "feat/base" }), indexNode(61, { repo: API, baseRefName: "feat/x" })]), ["mine: search"]),
      ok({ rateLimit: rl(1, 4790), nodes: [node(60, { baseRefName: "feat/base" }), node(61, { repo: API, baseRefName: "feat/x" })] }, ["ids[]=PR_60"]),
      { when: ["owner=example-org", "name=api"], reply: { code: 1, stderr: "HTTP 404: Not Found" } },
      ok({ rateLimit: rl(1, 4789), repository: { pullRequests: { nodes: [{ number: 59, title: "base", url: "u", headRefName: "feat/base", headRefOid: "o", baseRefName: "develop", mergedAt: "2026-11-25T00:00:00Z", mergeCommit: { oid: "m", parents: { totalCount: 2 } } }] } } }, ["owner=example-org", "name=widgets"]),
      { when: ["notifications"], reply: etagReply(200, '"n"') },
      { when: ["events"], reply: etagReply(200, '"e"') },
    ],
  },
  {
    name: "collect_live hydrate failure keeps cached copy",
    fn: "collect_live",
    args: ["alice", { ...prevSnap, merged: [{ repo: REPO, head: "x" }], merged_at: NOW - 10, merged_repos: [REPO] }, false],
    gh: [ok(idx([indexNode(10, { updatedAt: "2026-11-28T00:00:00Z" })]), ["mine: search"]), { when: ["ids[]="], reply: { code: 1, stderr: "secondary rate limit" } }],
  },
  {
    name: "collect_live reuses a fresh merged list for a stack repo",
    fn: "collect_live",
    args: ["alice", { ...prevSnap, prs: [pr(70, { base: "feat/base", rollup_state: "SUCCESS" })], merged: [{ repo: REPO, number: 69, head: "feat/base", merged_at: "2025-11-30T00:00:00Z" }], merged_at: NOW - 10, merged_repos: [REPO] }, false],
    gh: [ok(idx([indexNode(70, { baseRefName: "feat/base" })]), ["mine: search"]), ok({ rateLimit: rl(1, 4000), repository: { pullRequests: { nodes: [] } } }, ["owner=example-org", "name=widgets"])],
  },
  {
    name: "collect_live old snapshot without window_days skips the 304 gate",
    fn: "collect_live",
    args: ["alice", { ...prevSnap, window_days: undefined as unknown as Json }, true],
    gh: [...etag304, ok(idx([]), ["mine: search"])],
  },
  { name: "collect_live index rate limited", fn: "collect_live", args: ["alice", null, false], gh: [{ when: ["mine: search"], reply: { code: 1, stderr: "API rate limit exceeded" } }] },
  {
    name: "lookup_pr_states two chunks",
    fn: "lookup_pr_states",
    args: [Array.from({ length: 52 }, (_, i) => [i === 51 ? 'odd"org/re po' : REPO, i + 1])],
    gh: [
      { when: ["p50: repository"], reply: { stdout: JSON.stringify({ data: { p0: { pullRequest: { state: "MERGED" } }, p1: { pullRequest: null }, p2: null, p3: { pullRequest: { state: "OPEN" } } } }) } },
      { when: ["p0: repository"], reply: { stdout: JSON.stringify({ data: { p0: { pullRequest: { state: "CLOSED" } }, p1: { pullRequest: { state: "" } }, p49: { pullRequest: { state: "MERGED" } } } }) } },
    ],
  },
  { name: "lookup_pr_states empty", fn: "lookup_pr_states", args: [[]], gh: [] },
  { name: "lookup_pr_states bad repo", fn: "lookup_pr_states", args: [[["noslash", 1]]], gh: [] },
];

// --- state.db, seed and cache (fixtures built by fixtures.ts) ---

const fsCases: Case[] = [
  {
    name: "infer_pr_owners ranks chats",
    fn: "infer_pr_owners",
    args: [[pr(101), pr(102), pr(103), pr(104), pr(105, { repo: API }), { key: `${REPO}#106`, repo: REPO, number: 106, url: "" }, pr(1010), pr(107)], "$PATH:state.db"],
  },
  { name: "infer_pr_owners no prs", fn: "infer_pr_owners", args: [[], "$PATH:state.db"] },
  { name: "infer_pr_owners missing db", fn: "infer_pr_owners", args: [[pr(101)], "$PATH:missing.db"] },
  { name: "infer_pr_owners not a database", fn: "infer_pr_owners", args: [[pr(101)], "$PATH:garbage.db"] },
  { name: "infer_pr_owners no fts table", fn: "infer_pr_owners", args: [[pr(101)], "$PATH:nofts.db"] },
  { name: "infer_pr_owners many prs chunked", fn: "infer_pr_owners", args: [Array.from({ length: 45 }, (_, i) => pr(i === 44 ? 101 : 2000 + i)), "$PATH:state.db"] },
  { name: "session_meta", fn: "session_meta", args: ["$PATH:state.db"] },
  { name: "session_meta missing", fn: "session_meta", args: ["$PATH:missing.db"] },
  { name: "session_meta garbage", fn: "session_meta", args: ["$PATH:garbage.db"] },
  { name: "session_meta none", fn: "session_meta", args: [null] },
  { name: "load_seed_snapshot", fn: "load_seed_snapshot", args: ["$PATH:shepherd.db"] },
  { name: "load_seed_snapshot empty table", fn: "load_seed_snapshot", args: ["$PATH:shepherd-empty.db"] },
  { name: "load_seed_snapshot bad blob", fn: "load_seed_snapshot", args: ["$PATH:shepherd-bad.db"] },
  { name: "load_seed_snapshot missing", fn: "load_seed_snapshot", args: ["$PATH:missing.db"] },
  ...["cache-garbage.gz", "cache-notjson.gz", "cache-noprs.gz", "cache-list.gz", "cache-odd.gz", "missing.gz"].map(f => ({ name: `load_disk_cache ${f}`, fn: "load_disk_cache", args: [`$PATH:${f}`] })),
  { name: "load_disk_cache none", fn: "load_disk_cache", args: [null] },
  { name: "cache round trip full", fn: "cache", args: [{ viewer: "alice", taken_at: NOW, prs: [pr(1, { title: "Ünïcode ✨ \u2028 \"quotes\"" })], merged: [], nan: "NaN" }, { [`${REPO}#1`]: { session: "s", title: "t", source: "portal", archived: false, explicit: false }, [`${REPO}#2`]: null }, "/tmp/nako-parity-home/state.db"] },
  { name: "cache round trip no inferred", fn: "cache", args: [{ prs: [] }, null, null] },
];

// --- PRService ---

const snap = (n: number, extra: Record<string, Json> = {}): Json => ({ viewer: "alice", taken_at: NOW - 1.5, window_days: 30, prs: [pr(n, { title: `Snapshot ${n}` })], merged: [], ...extra });
const serviceCases: Case[] = [
  {
    name: "service disk cache and stale-while-revalidate",
    fn: "service",
    viewer: "alice",
    cache: true,
    collector: [snap(101), snap(102)],
    steps: [{ op: "snapshot" }, { op: "advance", s: 120 }, { op: "snapshot" }, { op: "idle" }, { op: "snapshot" }, { op: "restart" }, { op: "snapshot" }],
  },
  {
    name: "service passive never polls",
    fn: "service",
    viewer: "alice",
    collector: [snap(201)],
    steps: [{ op: "snapshot", passive: true }, { op: "snapshot" }, { op: "advance", s: 600 }, { op: "snapshot", passive: true }, { op: "for_session", session: "nobody", passive: true }],
  },
  {
    name: "service throttles when rate limit low",
    fn: "service",
    viewer: "alice",
    collector: [snap(301, { rate_limit: { remaining: 200, limit: 5000, resetAt: "2099-01-01T00:00:00Z", points_used: 2 } })],
    steps: [{ op: "snapshot" }, { op: "advance", s: 180 }, { op: "snapshot" }, { op: "snapshot", refresh: true }],
  },
  {
    name: "service pending CI shortens the ttl",
    fn: "service",
    viewer: "alice",
    ttl: 300,
    collector: [{ viewer: "alice", taken_at: NOW, prs: [pr(401, { checks: [check("ci", "pending")] })], merged: [], rate_limit: { remaining: 4000 } }, snap(402)],
    steps: [{ op: "snapshot" }, { op: "advance", s: 100 }, { op: "snapshot" }, { op: "idle" }, { op: "snapshot" }],
  },
  {
    name: "service rate-limited refresh backs off",
    fn: "service",
    viewer: "alice",
    collector: [snap(501), { $raise: "gh api graphql: API rate limit exceeded for user (HTTP 403)" }, snap(502, { errors: ["hydrate: secondary rate limit"] }), snap(503)],
    steps: [
      { op: "snapshot" },
      { op: "advance", s: 61 },
      { op: "snapshot", refresh: true },
      { op: "advance", s: 120 },
      { op: "snapshot" },
      { op: "advance", s: 200 },
      { op: "snapshot" },
      { op: "idle" },
      { op: "snapshot", refresh: true },
      { op: "snapshot", refresh: true },
    ],
  },
  {
    name: "service first refresh fails",
    fn: "service",
    viewer: null,
    collector: [{ $raise: "HTTP 502 bad gateway" }],
    steps: [{ op: "snapshot" }, { op: "snapshot", passive: true }],
  },
  {
    name: "service settles links that left the open list",
    fn: "service",
    viewer: "alice",
    links: [link("chat-700", 700, { title: "Merged one" }), link("chat-701", 701, { title: "Closed one", linked_at: 101 }), link("chat-702", 702, { linked_at: 102 }), link("chat-703", 703, { linked_at: 103 }), link("chat-704", 703, { linked_at: 104 })],
    lookup: { [`${REPO}#700`]: "merged", [`${REPO}#701`]: "closed", [`${REPO}#703`]: "open" },
    collector: [{ viewer: "alice", taken_at: NOW, prs: [pr(702, { title: "Still listed" })], merged: [] }],
    steps: [{ op: "snapshot", refresh: true }, { op: "advance", s: 60 }, { op: "snapshot", refresh: true }, { op: "advance", s: 3600 }, { op: "snapshot", refresh: true }, { op: "for_session", session: "chat-700" }],
  },
  {
    name: "service owners from state.db with a group lead",
    fn: "service",
    viewer: "alice",
    home: "$PATH:home",
    groups: leadGroups,
    links: [link("worker-sess", 5149)],
    collector: [{ viewer: "alice", taken_at: NOW, prs: [pr(5149, { head: "rent-a", base: "main" }), pr(101), pr(102)], merged: [] }],
    steps: [{ op: "snapshot" }, { op: "for_session", session: "worker-sess" }, { op: "for_session", session: "s-a2" }],
  },
  {
    name: "service run loop paces watched and idle syncs",
    fn: "service",
    viewer: "alice",
    collector: [snap(601), snap(602), snap(603), snap(604)],
    steps: [{ op: "run", ticks: 60, watched: [true, true, true, true, true, true, true, true, true, false] }],
  },
];

const ttlEdge = (name: string, extra: Record<string, Json>, advance: number): Case => ({
  name: `service ${name} at +${advance}s`,
  fn: "service",
  viewer: "alice",
  collector: [snap(801, extra), snap(802)],
  steps: [{ op: "snapshot" }, { op: "advance", s: advance }, { op: "snapshot" }, { op: "idle" }, { op: "snapshot", passive: true }],
});
const RESET_SOON = "2025-12-01T14:50:00.500Z";
serviceCases.push(
  ...[59.5, 60.5].map(a => ttlEdge("default ttl", {}, a)),
  ...[914.5, 915.5].map(a => ttlEdge("low quota with no reset time", { rate_limit: { remaining: 200 } }, a)),
  ...[614.5, 615.5].map(a => ttlEdge("low quota resetting in ten minutes", { rate_limit: { remaining: 200, resetAt: RESET_SOON } }, a)),
  ...[3599.5, 3600.5].map(a => ttlEdge("low quota capped at an hour", { rate_limit: { remaining: 200, resetAt: "2099-01-01T00:00:00Z" } }, a)),
  ...[299.5, 300.5, 599.5, 600.5].map(a => ({
    name: `service backoff after one rate-limited refresh at +${a}s`,
    fn: "service",
    viewer: "alice",
    collector: [snap(901), { $raise: "API rate limit exceeded" }, snap(902)],
    steps: [{ op: "snapshot" }, { op: "advance", s: 61 }, { op: "snapshot", refresh: true }, { op: "advance", s: a }, { op: "snapshot" }, { op: "idle" }],
  }) as Case),
  ...[1799.5, 1800.5].map(a => ({
    name: `service backoff capped after two rate-limited refreshes at +${a}s`,
    fn: "service",
    viewer: "alice",
    collector: [snap(911), { $raise: "API rate limit exceeded" }, { $raise: "secondary rate limit" }, snap(912)],
    steps: [{ op: "snapshot" }, { op: "advance", s: 61 }, { op: "snapshot", refresh: true }, { op: "snapshot", refresh: true }, { op: "advance", s: a }, { op: "snapshot" }, { op: "idle" }],
  }) as Case),
  {
    name: "service restart keeps the cached snapshot's age",
    fn: "service",
    viewer: "alice",
    cache: true,
    collector: [{ viewer: "alice", taken_at: NOW - 59.5, window_days: 30, prs: [pr(950)], merged: [] }, snap(951)],
    steps: [{ op: "snapshot" }, { op: "restart" }, { op: "snapshot" }, { op: "idle" }],
  },
  {
    name: "service restart with a cache just past the ttl",
    fn: "service",
    viewer: "alice",
    cache: true,
    collector: [{ viewer: "alice", taken_at: NOW - 60.5, window_days: 30, prs: [pr(960)], merged: [] }, snap(961)],
    steps: [{ op: "snapshot" }, { op: "restart" }, { op: "snapshot" }, { op: "idle" }],
  },
);

// One tick under, at and over each refresh threshold, driven by the injected clocks.
const mergedEdge = (age: number): Case => ({
  name: `collect_live merged list ${age}s old`,
  fn: "collect_live",
  args: ["alice", { ...prevSnap, prs: [pr(70, { base: "feat/base", rollup_state: "SUCCESS" })], merged: [{ repo: REPO, number: 69, head: "feat/base", merged_at: "2025-11-30T00:00:00Z" }], merged_at: NOW - age, merged_repos: [REPO] }, false],
  gh: [ok(idx([indexNode(70, { baseRefName: "feat/base" })]), ["mine: search"]), ok({ rateLimit: rl(1, 4000), repository: { pullRequests: { nodes: [] } } }, ["owner=example-org", "name=widgets"])],
});
const quotaEdge = (remaining: number): Case => ({
  name: `service ${remaining} points left at +60.5s`,
  fn: "service",
  viewer: "alice",
  collector: [snap(970, { rate_limit: { remaining } }), snap(971)],
  steps: [{ op: "snapshot" }, { op: "advance", s: 60.5 }, { op: "snapshot" }, { op: "idle" }, { op: "snapshot", passive: true }],
});
const pendingCiEdge = (advance: number): Case => ({
  name: `service pending CI with a 300s ttl at +${advance}s`,
  fn: "service",
  viewer: "alice",
  ttl: 300,
  collector: [{ viewer: "alice", taken_at: NOW, prs: [pr(980, { checks: [check("ci", "pending")] })], merged: [] }, snap(981)],
  steps: [{ op: "snapshot" }, { op: "advance", s: advance }, { op: "snapshot" }, { op: "idle" }, { op: "snapshot", passive: true }],
});
const recheckEdge = (advance: number): Case => ({
  name: `service rechecks a still-open link after ${advance}s`,
  fn: "service",
  viewer: "alice",
  links: [link("chat-990", 990)],
  lookup: { [`${REPO}#990`]: "open" },
  collector: [{ viewer: "alice", taken_at: NOW, prs: [], merged: [] }],
  steps: [{ op: "snapshot", refresh: true }, { op: "advance", s: advance }, { op: "snapshot", refresh: true }],
});
const edgeCases: Case[] = [
  ...[899.5, 900, 900.5].map(mergedEdge),
  ...[499, 500, 501].map(quotaEdge),
  ...[89.5, 90, 90.5].map(pendingCiEdge),
  ...[899.5, 900, 900.5].map(recheckEdge),
];

export const CASES: Case[] = [
  ...refs,
  ...readOnlyCases,
  ...misc,
  ...rehydrate,
  ...normalizeCases,
  ...stacksCases,
  ...evalCases,
  ...ownerCases,
  ...viewCases,
  ...ghCases,
  ...collectCases,
  ...fsCases,
  ...serviceCases,
  ...edgeCases,
];
