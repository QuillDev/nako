/** Plan limits for the ChatGPT (Codex) and Antigravity subscriptions, shaped like the Claude pool's windows. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential } from "./auth.ts";
import type { FetchLike } from "./http.ts";
import { CODEX_BASE_URL } from "./openai.ts";
import type { UsageWindow } from "./claude-pool.ts";

type Json = Record<string, unknown>;

const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** An ISO reset time, or null for a missing or epoch-zero one (agy reports 1970 for an untouched bucket). */
function resetAt(value: Date): string | null {
  return value.getTime() > 0 ? value.toISOString() : null;
}

const CODEX_WINDOWS_BY_SECONDS: Record<number, string> = { 18000: "Current session", 604800: "Current week" };

/** The usage endpoint beside a Codex base URL: ChatGPT `/backend-api` bases use `/wham/`, others `/api/codex/`. */
function codexUsageUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/codex$/, "");
  return base + (base.includes("/backend-api") ? "/wham/usage" : "/api/codex/usage");
}

/** Windows are labelled by their published length, since a weekly-only plan reports its week as `primary_window`. */
export function codexWindows(body: Json): UsageWindow[] {
  const rateLimit = object(body.rate_limit);
  const windows: UsageWindow[] = [];
  for (const [key, fallback] of [["primary_window", "Current session"], ["secondary_window", "Current week"]] as const) {
    const window = object(rateLimit[key]);
    const used = number(window.used_percent);
    if (used === null) continue;
    const seconds = number(window.limit_window_seconds);
    const reset = number(window.reset_at);
    windows.push({
      label: (seconds !== null && CODEX_WINDOWS_BY_SECONDS[seconds]) || fallback,
      used_percent: used,
      resets_at: reset === null ? null : resetAt(new Date(reset * 1000)),
    });
  }
  return windows;
}

export async function codexUsage(credential: Credential, fetchImpl: FetchLike, baseUrl = CODEX_BASE_URL): Promise<UsageWindow[]> {
  if (credential.kind !== "oauth") return [];
  const headers: Record<string, string> = { authorization: `Bearer ${credential.accessToken}`, accept: "application/json", "user-agent": "nako-bun" };
  if (credential.accountId) headers["ChatGPT-Account-ID"] = credential.accountId;
  const res = await fetchImpl(codexUsageUrl(baseUrl), { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`ChatGPT usage request failed (HTTP ${res.status})`);
  return codexWindows(object(await res.json()));
}

/** "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude/GPT". */
function agyGroup(name: unknown): string {
  const words = String(name ?? "").split(/\s+/).filter(Boolean);
  if (words.at(-1)?.toLowerCase() === "models") words.pop();
  return words.join(" ").replace(" and ", "/");
}

/** One window per agy quota bucket; a bucket without a remaining fraction is skipped, never zero-filled. */
export function agyWindows(body: Json): UsageWindow[] {
  const command = object(body.command);
  if (body.status !== "SUCCESS" || body.num_turns !== 0 || command.name !== "usage") return [];
  const windows: UsageWindow[] = [];
  for (const group of Array.isArray(object(command.data).groups) ? (object(command.data).groups as unknown[]) : []) {
    const name = agyGroup(object(group).name);
    for (const item of Array.isArray(object(group).buckets) ? (object(group).buckets as unknown[]) : []) {
      const bucket = object(item);
      const remaining = number(bucket.remaining_fraction);
      if (remaining === null) continue;
      const period = bucket.window === "weekly" ? "7d" : String(bucket.window ?? "");
      const reset = typeof bucket.reset_time === "string" ? new Date(bucket.reset_time) : null;
      windows.push({
        label: [name, period].filter(Boolean).join(" "),
        used_percent: (1 - Math.min(1, Math.max(0, remaining))) * 100,
        resets_at: reset && !Number.isNaN(reset.getTime()) ? resetAt(reset) : null,
      });
    }
  }
  return windows;
}

// Print-mode slash commands arrived in agy 1.1.11; older builds send "/usage" to the model and spend quota.
const MIN_AGY_VERSION = [1, 1, 11];

async function runAgy(command: string, args: string[], cwd: string, timeoutMs: number): Promise<string | null> {
  const proc = Bun.spawn([command, ...args], {
    cwd, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  try {
    const text = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? text : null;
  } finally {
    clearTimeout(timer);
  }
}

/** Quota windows from `agy -p /usage`, which agy answers from its own sign-in without a model turn. */
export async function agyUsage(command: string): Promise<UsageWindow[]> {
  const cwd = mkdtempSync(join(tmpdir(), "nako-agy-usage-"));
  try {
    const version = /(\d+)\.(\d+)\.(\d+)/.exec((await runAgy(command, ["--version"], cwd, 3_000)) ?? "")?.slice(1).map(Number);
    const newer = version?.map((part, i) => part - MIN_AGY_VERSION[i]!).find((diff) => diff !== 0) ?? 0;
    if (!version || newer < 0) return [];
    const out = await runAgy(command, ["-p", "/usage", "--output-format", "json", "--print-timeout", "6s"], cwd, 8_000);
    if (!out) return [];
    try {
      return agyWindows(object(JSON.parse(out)));
    } catch {
      return [];
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
