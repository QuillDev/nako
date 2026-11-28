import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const McpServerConfigSchema = z
  .object({
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
    auth: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
    timeout: z.number().optional(),
    connect_timeout: z.number().optional(),
    deferred: z.boolean().optional(),
    tools: z.array(z.string()).optional(),
    disabled_tools: z.array(z.string()).optional(),
  })
  .passthrough();

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const AppConfigSchema = z
  .object({
    model: z
      .object({
        default: z.string().optional(),
        provider: z.string().optional(),
        base_url: z.string().optional(),
        api_key: z.string().optional(),
        api_mode: z.string().optional(),
      })
      .passthrough()
      .optional(),
    fallback_model: z
      .object({
        provider: z.string().optional(),
        model: z.string().optional(),
        base_url: z.string().optional(),
      })
      .passthrough()
      .optional(),
    database: z
      .object({
        url: z.string().optional(),
      })
      .passthrough()
      .optional(),
    terminal: z
      .object({
        cwd: z.string().optional(),
        timeout: z.number().optional(),
      })
      .passthrough()
      .optional(),
    memory: z
      .object({
        memory_enabled: z.boolean().optional(),
        user_profile_enabled: z.boolean().optional(),
        memory_char_limit: z.number().optional(),
        user_char_limit: z.number().optional(),
      })
      .passthrough()
      .optional(),
    mcp_servers: z.record(z.string(), McpServerConfigSchema).optional(),
    platforms: z.record(z.string(), z.unknown()).optional(),
    slack: z.looseObject({
      channel_prompts: z.record(z.string(), z.string()).optional(),
      free_response_channels: z.union([z.string(), z.array(z.string())]).optional(),
    }).optional(),
    platform_hints: z.record(z.string(), z.looseObject({ append: z.string().optional() })).optional(),
    cron: z.record(z.string(), z.unknown()).optional(),
    browser: z.record(z.string(), z.unknown()).optional(),
    image_gen: z.record(z.string(), z.unknown()).optional(),
    prompt_caching: z.record(z.string(), z.unknown()).optional(),
    compression: z.record(z.string(), z.unknown()).optional(),
    agent: z
      .object({
        max_turns: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type AppConfig = z.infer<typeof AppConfigSchema>;

const SlackExtraSchema = z.looseObject({
  free_response_channels: z.union([z.string(), z.array(z.string())]).optional(),
  allow_bots: z.union([z.string(), z.boolean()]).optional(),
  allow_admin_from: z.union([z.string(), z.array(z.string())]).optional(),
});

/** A config list given either as "a,b" or as a YAML list. */
function idList(value: string | string[]): string[] {
  return (typeof value === "string" ? value.split(",") : value).map((c) => c.trim()).filter(Boolean);
}

/** Slack settings in config.yaml; `platforms.slack.extra` wins over the top-level `slack` block. */
export function slackSettings(config: AppConfig) {
  const slack = z.looseObject({ extra: SlackExtraSchema.optional() }).safeParse(config.platforms?.slack);
  const extra = slack.success ? slack.data.extra ?? {} : {};
  const channels = extra.free_response_channels ?? config.slack?.free_response_channels ?? [];
  return {
    freeResponseChannels: idList(channels),
    adminUsers: idList(extra.allow_admin_from ?? []),
    allowBots: extra.allow_bots !== false && extra.allow_bots !== "none",
    channelPrompts: config.slack?.channel_prompts ?? {},
    append: config.platform_hints?.slack?.append ?? "",
  };
}

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function getRootHome(override?: string): string {
  return resolve(
    override ??
      process.env.NAKO_BUN_HOME ??
      join(homedir(), ".nako-bun"),
  );
}

export function validateProfileName(name: string): string {
  const cleaned = name.trim();
  if (cleaned === "default") return "default";
  if (!PROFILE_NAME_RE.test(cleaned)) {
    throw new Error(`Invalid profile name "${name}". Use letters, numbers, hyphens, or underscores.`);
  }
  return cleaned;
}

export function getProfileHome(profile = "default", rootHome?: string): string {
  const root = getRootHome(rootHome);
  const valid = validateProfileName(profile);
  return valid === "default" ? root : join(root, "profiles", valid);
}

export function listProfiles(rootHome?: string): string[] {
  const root = getRootHome(rootHome);
  const profiles = ["default"];
  const dir = join(root, "profiles");
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && PROFILE_NAME_RE.test(entry.name)) {
        profiles.push(entry.name);
      }
    }
  }
  return profiles.toSorted((a, b) => (a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b)));
}

export function ensureProfileDirs(profileHome: string): void {
  for (const sub of ["", "memories", "skills", "cron", "agent-secrets", "mcp-tokens", "attachments", "cache/scratch"]) {
    mkdirSync(sub ? join(profileHome, sub) : profileHome, { recursive: true, mode: 0o700 });
  }
}

export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

export function loadProfileEnv(profileHome: string): Record<string, string> {
  const envPath = join(profileHome, ".env");
  if (!existsSync(envPath)) return {};
  return parseEnvFile(readFileSync(envPath, "utf8"));
}

export function loadProfileConfig(profileHome: string): AppConfig {
  const cfgPath = join(profileHome, "config.yaml");
  if (!existsSync(cfgPath)) return {};
  const parsed = YAML.parse(readFileSync(cfgPath, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object") return {};
  return AppConfigSchema.parse(parsed);
}

export function loadSoulPrompt(profileHome: string): string {
  const soulPath = join(profileHome, "SOUL.md");
  if (!existsSync(soulPath)) return "";
  return readFileSync(soulPath, "utf8").trim();
}
