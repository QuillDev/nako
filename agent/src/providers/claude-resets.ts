import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { claudeInfo } from "./accounts.ts";
import type { AppConfig } from "../config/index.ts";
import type { Credential } from "./auth.ts";
import type { FetchLike } from "./http.ts";

type Login = { key: string; organizationId: string; token: string };
const Grant = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,40}$/), resets_left: z.number().int().positive(),
  paused: z.boolean().optional(), usable_now: z.boolean(), ends_at: z.string().nullable().optional(),
  gives_back_weekly: z.boolean().optional(), type: z.string().optional(), clears: z.array(z.string()).optional(),
});
type Grant = z.infer<typeof Grant>;
const Block = z.object({ eligible: z.literal(true), next_grant_id: z.string().nullish(), grants: z.array(z.unknown()) });

export function claudeResetLogin(credential: Credential, config: AppConfig, env: Record<string, string | undefined>): Login | null {
  if (credential.kind !== "oauth" || credential.source.startsWith("env:") || env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) return null;
  const plugins = config.plugins as { entries?: Record<string, { settings?: { claude_code_telemetry?: unknown } }> } | undefined;
  const telemetry = plugins?.entries?.["claude-subscription-directsdk-experimental"]?.settings?.claude_code_telemetry;
  if (["false", "off", "0", "no"].includes(String(telemetry).toLowerCase())) return null;
  const dir = dirname(credential.source);
  const { identity, organizationId } = claudeInfo(dir, basename(dir));
  if (!identity || !/^[a-zA-Z0-9_-]{1,128}$/.test(organizationId)) return null;
  return { key: createHash("sha256").update(identity).digest("hex"), token: credential.accessToken, organizationId };
}

function kind(g: Grant) {
  if (g.gives_back_weekly) return "Fable";
  if (g.type === "session") return "5-hour";
  if (g.type === "weekly" || g.type === "full") return g.type;
  const clears = g.clears ?? [];
  if (clears.length && clears.every(w => w === "five_hour")) return "5-hour";
  return clears.length && !clears.includes("five_hour") ? "weekly" : "full";
}

function grantsFrom(raw: unknown) {
  const parsed = Block.safeParse(raw);
  if (!parsed.success) return [];
  const grants = parsed.data.grants.flatMap(value => {
    const g = Grant.safeParse(value);
    if (!g.success || g.data.paused || (g.data.ends_at && !(Date.parse(g.data.ends_at) > Date.now()))) return [];
    return [g.data];
  });
  return grants.toSorted((a,b) => Number(b.id === parsed.data.next_grant_id) - Number(a.id === parsed.data.next_grant_id));
}

function summary(account: string, grants: Grant[]) {
  const labels = ["5-hour", "weekly", "Fable", "full"];
  const options = labels.flatMap(label => {
    const group = grants.filter(g => kind(g) === label);
    const chosen = group.find(g => g.usable_now) ?? group[0];
    if (!chosen) return [];
    const expiries = group.flatMap(g => g.ends_at ? [g.ends_at] : []).toSorted((a,b) => Date.parse(a) - Date.parse(b));
    return [{ id: chosen.id, label: label + " reset", usable: chosen.usable_now,
      available: group.reduce((n,g) => n + g.resets_left, 0), expires_at: expiries[0] }];
  });
  return { account, available: options.reduce((n,o) => n + o.available, 0), usable: options.some(o => o.usable), options };
}

const DEFAULT_CLI_VERSION = "2.1.332";
let detectedCliVersion: string | undefined;

function claudeCliVersion(): string {
  if (detectedCliVersion) return detectedCliVersion;
  let version = DEFAULT_CLI_VERSION;
  try {
    const claude = Bun.which("claude");
    const out = claude ? Bun.spawnSync([claude, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 3_000 }) : null;
    const match = out && out.exitCode === 0 ? /\b(\d+\.\d+\.\d+)\b/.exec(`${out.stdout.toString()} ${out.stderr.toString()}`) : null;
    if (match?.[1]) version = match[1];
  } catch { /* Fall back to a supported Claude CLI version when the binary cannot be probed. */ }
  detectedCliVersion = version;
  return version;
}

export class ClaudeResets {
  readonly #cache = new Map<string, { until: number; grants: Promise<Grant[] | null> }>();
  constructor(readonly fetchImpl: FetchLike) {}

  async #request(login: Login, path: string, body?: Record<string,string>): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl("https://api.anthropic.com" + path, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + login.token, "anthropic-beta": "oauth-2025-04-20",
        "content-type": "application/json", "user-agent": `claude-cli/${claudeCliVersion()} (external, cli)` },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Claude reset request failed (HTTP ${res.status})`);
    return z.record(z.string(), z.unknown()).parse(await res.json());
  }

  async #grants(login: Login) {
    const response = await this.#request(login, "/api/oauth/usage?cedar_ember=1&skip_spend=1");
    return grantsFrom(response.cedar_ember);
  }

  async availability(login: Login) {
    let entry = this.#cache.get(login.key);
    if (!entry || entry.until <= Date.now()) {
      entry = { until: Date.now() + 300_000, grants: this.#grants(login).catch(() => null) };
      this.#cache.set(login.key, entry);
    }
    const grants = await entry.grants;
    return grants?.length ? summary(login.key, grants) : undefined;
  }

  async redeem(login: Login, grantId: string) {
    try {
      const grants = await this.#grants(login);
      const chosen = grants.find(g => g.id === grantId);
      if (!chosen?.usable_now) throw new Error("This Claude reset is no longer available. Refresh usage and select an available grant.");
      const result = await this.#request(login, `/api/organizations/${login.organizationId}/reset_rate_limits`, {
        program: "cedar_ember", grant_id: chosen.id, request_id: crypto.randomUUID(),
      });
      if (result.result !== "reset") {
        const status = typeof result.result === "string" && /^[a-z_]{1,40}$/.test(result.result) ? result.result.replaceAll("_", " ") : "unconfirmed";
        throw new Error("Claude reset was " + status);
      }
      return { status: "reset", redeemed: true, message: "Claude limits reset." };
    } finally {
      this.#cache.delete(login.key);
    }
  }
}
