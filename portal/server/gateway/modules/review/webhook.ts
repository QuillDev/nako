/** GitHub's webhook: starts the first review of a PR, and says which PRs had something happen. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { type GitHub, ItemSchema, type Pull, PullSchema } from "./github.ts";
import { prKey, type ReviewContext } from "./watches.ts";

const FIRST_REVIEW = new Set(["opened", "reopened", "ready_for_review"]);
const PayloadSchema = z.object({
  action: z.string().optional(),
  sender: z.object({ id: z.int().positive().optional(), login: z.string(), type: z.string() }).nullish(),
  repository: z.object({ full_name: z.string() }).optional(),
  pull_request: z.unknown().optional(),
  issue: z.object({ number: z.number(), pull_request: z.unknown().optional() }).optional(),
  comment: ItemSchema.optional(),
  check_run: z.object({ head_sha: z.string(), pull_requests: z.array(z.object({ number: z.number() })).default([]) }).optional(),
});
type Payload = z.infer<typeof PayloadSchema>;

/** A PR's first-review thread; saved before the thread starts. */
export type Reviewed = { head: string; at: number; session: string | null };

/** A PR something happened to, by number, or by head when GitHub didn't say which. */
export type Touched = { repo: string; pr?: number; head?: string };

export function signed(secret: string, body: string, header: string | null): boolean {
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const sent = Buffer.from(header ?? "");
  return sent.length === want.length && timingSafeEqual(sent, want);
}

function skipReason(pull: Pull, { settings }: ReviewContext): string | null {
  const author = pull.user?.login ?? "";
  if (pull.draft || pull.state !== "open") return "draft or not open";
  if (pull.user?.type === "Bot" || author.endsWith("[bot]")) return "a bot's PR";
  if (settings.skip_authors.includes(author)) return `${author} opted out`;
  if (pull.title.toLowerCase().startsWith("cutover")) return "a release";
  if (settings.skip_bases.includes(pull.base.ref) && settings.skip_heads.includes(pull.head.ref)) return "a release";
  return null;
}

function owner(ctx: ReviewContext, user: Pull["user"]) {
  return user?.type === "User" && !!user.id && String(user.id) === ctx.settings.owner_id;
}

async function firstReview(ctx: ReviewContext, repo: string, pull: Pull) {
  const key = prKey(repo, pull.number);
  if (!owner(ctx, pull.user) || skipReason(pull, ctx)) return;
  const done = await ctx.store.get<Reviewed>(`reviewed:${key}`);
  if (done?.session) return;
  const author = pull.user?.login ?? "";
  const values: Record<string, string> = { repo, number: String(pull.number), url: pull.html_url, head: pull.head.sha, author, title: "(see GitHub)", base: "(see GitHub)" };
  const brief = ctx.settings.brief.replaceAll(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
  const started: Reviewed = { head: pull.head.sha, at: Date.now() / 1000, session: null };
  started.session = await ctx.startThread({ key: `first:${key}`, title: `auto review ${key} (${author})`, text: brief, preset: ctx.settings.preset, archived: true });
  await ctx.store.set(`reviewed:${key}`, started);
}

function mentioned(ctx: ReviewContext, payload: Payload): boolean {
  const name = ctx.settings.mention.trim().replace(/^@/, "");
  const { comment } = payload;
  if (!name || payload.action !== "created" || !comment) return false;
  if (comment.user?.type === "Bot" || comment.user?.login.endsWith("[bot]")) return false;
  const escaped = name.replaceAll(/[^\w-]/g, String.raw`\$&`);
  return new RegExp(String.raw`(?<![\w-])@${escaped}(?![\w-])`, "i").test(comment.body ?? "");
}

function touchedBy(event: string, repo: string, payload: Payload): Touched[] {
  if (event === "issue_comment") return payload.issue?.pull_request ? [{ repo, pr: payload.issue.number }] : [];
  if (event === "check_run" && payload.check_run) {
    const { pull_requests: pulls, head_sha: head } = payload.check_run;
    return pulls.length > 0 ? pulls.map((p) => ({ repo, pr: p.number })) : [{ repo, head }];
  }
  const pull = z.object({ number: z.number() }).safeParse(payload.pull_request);
  return pull.success ? [{ repo, pr: pull.data.number }] : [];
}

/** Acts on one delivery. Returns the PRs it touched. */
export async function handleDelivery(ctx: ReviewContext, github: GitHub, event: string, body: string): Promise<Touched[]> {
  const payload = PayloadSchema.parse(JSON.parse(body));
  const repo = payload.repository?.full_name;
  if (!repo || (ctx.settings.repos.length > 0 && !ctx.settings.repos.includes(repo))) return [];
  if (ctx.settings.skip_repos.some((name) => name.toLowerCase() === repo.toLowerCase())) return touchedBy(event, repo, payload);
  // A signed event authenticates GitHub, not the person asking for owner tools.
  if (!owner(ctx, payload.sender)) return touchedBy(event, repo, payload);
  if (event === "pull_request" && FIRST_REVIEW.has(payload.action ?? "")) {
    await firstReview(ctx, repo, PullSchema.parse(payload.pull_request));
  } else if (event === "issue_comment" || event === "pull_request_review_comment") {
    const number = touchedBy(event, repo, payload)[0]?.pr;
    if (number && owner(ctx, payload.comment?.user) && mentioned(ctx, payload)) {
      await firstReview(ctx, repo, await github.pull(repo, number));
    }
  }
  return touchedBy(event, repo, payload);
}
