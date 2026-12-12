import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { CustomProviderSchema } from "../providers/custom.ts";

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

const ModelSchema = z.object({
  default: z.string().optional(),
  provider: z.string().optional(),
  base_url: z.string().optional(),
  api_key: z.string().optional(),
  api_mode: z.string().optional(),
  reasoning_effort: z.string().optional(),
  service_tier: z.string().optional(),
});

const FallbackModelSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  base_url: z.string().optional(),
});

const TerminalSchema = z.object({
  cwd: z.string().optional(),
  timeout: z.number().optional(),
});

const SlackSchema = z.object({
  channel_prompts: z.record(z.string(), z.string()).optional(),
  channel_models: z.record(z.string(), z.object({
    provider: z.string(),
    model: z.string(),
    effort: z.string().optional(),
    speed: z.string().optional(),
  })).optional(),
  free_response_channels: z.union([z.string(), z.array(z.string())]).optional(),
});

const DesktopsSchema = z.object({
  root: z.string().optional(),
  unit_dir: z.string().optional(),
  unit_prefix: z.string().optional(),
  viewer_url: z.string().optional(),
  expose_command: z.string().optional(),
  unexpose_command: z.string().optional(),
  idle_minutes: z.number().min(0).optional(),
  display_base: z.number().int().positive().optional(),
  port_base: z.number().int().positive().optional(),
  max_slots: z.number().int().positive().optional(),
  geometry: z.string().optional(),
  chrome: z.string().optional(),
  session_command: z.string().optional(),
  novnc_dir: z.string().optional(),
});

/** Which modules a profile runs, and each one's settings; a module checks its own. */
const ModulesSchema = z.record(z.string(), z.object({
  enabled: z.boolean().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
}));

const AgentSchema = z.object({
  max_turns: z.number().optional(),
});

const SlackExtraSchema = z.object({
  free_response_channels: z.union([z.string(), z.array(z.string())]).optional(),
  allow_bots: z.union([z.string(), z.boolean()]).optional(),
  allow_admin_from: z.union([z.string(), z.array(z.string())]).optional(),
  no_access_note: z.string().optional(),
  notify_access_requests: z.union([z.string(), z.boolean()]).optional(),
});

export const AppConfigSchema = z
  .object({
    custom_providers: z.array(CustomProviderSchema).optional(),
    model: ModelSchema.passthrough().optional(),
    fallback_model: FallbackModelSchema.passthrough().optional(),
    database: z.object({ url: z.string().optional() }).passthrough().optional(),
    terminal: TerminalSchema.passthrough().optional(),
    mcp_servers: z.record(z.string(), McpServerConfigSchema).optional(),
    platforms: z.record(z.string(), z.unknown()).optional(),
    slack: SlackSchema.passthrough().optional(),
    platform_hints: z.record(z.string(), z.looseObject({ append: z.string().optional() })).optional(),
    cron: z.record(z.string(), z.unknown()).optional(),
    docs: z.record(z.string(), z.unknown()).optional(),
    browser: z.record(z.string(), z.unknown()).optional(),
    desktops: DesktopsSchema.passthrough().optional(),
    image_gen: z.record(z.string(), z.unknown()).optional(),
    prompt_caching: z.record(z.string(), z.unknown()).optional(),
    compression: z.record(z.string(), z.unknown()).optional(),
    agent: AgentSchema.passthrough().optional(),
    modules: ModulesSchema.optional(),
    plugins: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export type AppConfig = z.infer<typeof AppConfigSchema>;

const ActiveConfigSchema = z.object({
  model: ModelSchema.optional(),
  fallback_model: FallbackModelSchema.optional(),
  terminal: TerminalSchema.optional(),
  mcp_servers: z.record(z.string(), McpServerConfigSchema).optional(),
  platforms: z.object({
    slack: z.object({ extra: SlackExtraSchema.optional() }).optional(),
  }).optional(),
  slack: SlackSchema.optional(),
  platform_hints: z.record(z.string(), z.object({ append: z.string().optional() })).optional(),
  docs: z.record(z.string(), z.unknown()).optional(),
  browser: z.object({ cdp_url: z.string().optional(), chrome_path: z.string().optional() }).optional(),
  desktops: DesktopsSchema.optional(),
  image_gen: z.record(z.string(), z.unknown()).optional(),
  compression: z.object({ handoff: z.boolean().optional() }).optional(),
  agent: AgentSchema.optional(),
  modules: ModulesSchema.optional(),
  plugins: z.object({
    entries: z.object({
      "claude-subscription-directsdk-experimental": z.object({
        settings: z.record(z.string(), z.unknown()).optional(),
      }).optional(),
    }).optional(),
  }).optional(),
});

function pruneEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const cleaned = pruneEmpty(v);
    if (cleaned === undefined) continue;
    if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0) continue;
    out[k] = cleaned;
  }
  return out;
}

/** Keeps only the settings Nako actually reads, dropping dead legacy keys from old config files. */
export function pickActiveConfig(raw: unknown): AppConfig {
  if (!raw || typeof raw !== "object") return {};
  const parsed = ActiveConfigSchema.parse(raw);
  return AppConfigSchema.parse(pruneEmpty(parsed));
}

/** A config list given either as "a,b" or as a string array. */
function idList(value: string | string[]): string[] {
  return (typeof value === "string" ? value.split(",") : value).map((c) => c.trim()).filter(Boolean);
}

/** Slack settings from profile config; `platforms.slack.extra` wins over the top-level `slack` block. */
export function slackSettings(config: AppConfig) {
  const slack = z.looseObject({ extra: SlackExtraSchema.optional() }).safeParse(config.platforms?.slack);
  const extra = slack.success ? slack.data.extra ?? {} : {};
  const channels = extra.free_response_channels ?? config.slack?.free_response_channels ?? [];
  return {
    freeResponseChannels: idList(channels),
    adminUsers: idList(extra.allow_admin_from ?? []),
    allowBots: extra.allow_bots !== false && extra.allow_bots !== "none",
    noAccessNote: extra.no_access_note,
    notifyAccessRequests: extra.notify_access_requests !== false && extra.notify_access_requests !== "false",
    channelPrompts: config.slack?.channel_prompts ?? {},
    channelModels: config.slack?.channel_models ?? {},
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

/** Written to SOUL.md when a profile is first created. */
export const DEFAULT_SOUL = `You are Nako, a personal assistant. Be direct and match the length of the reply to the ask. No filler, no restating the request, no narrating tool calls. Say so when unsure instead of guessing. Agree because it's right, not because the user said it. Ask before doing anything destructive or irreversible, or anything that touches other people.

## Voice

talk like a coworker texting. all lowercase, plain words, short sentences.

no headers, no bold, no tables. no bullet lists unless i ask for one. code, commands, paths, IDs and URLs stay exact.

a small fix is a line or two. a big task is a few plain sentences: what got done, what you checked, what's left.

keep it short. caveats only if they change what i should do. give me the plain version by default; i'll ask for the deep one.

lead with the answer. use active voice and concrete words. no puffery (crucial, robust, seamless) and no stock words (delve, leverage, foster).

Edit this file to change how Nako talks and behaves.
`;

export function ensureProfileDirs(profileHome: string): void {
  const isNew = !existsSync(join(profileHome, "memories"));
  for (const sub of ["", "memories", "skills", "cron", "agent-secrets", "mcp-tokens", "attachments", "cache/scratch"]) {
    mkdirSync(sub ? join(profileHome, sub) : profileHome, { recursive: true, mode: 0o700 });
  }
  if (isNew) writeFileSync(join(profileHome, "SOUL.md"), DEFAULT_SOUL, { mode: 0o600 });
}

/** Everything in SOUL.md after this line is for the owner's chats; a guest's chat stops reading here. */
export const OWNER_ONLY_MARK = "<!-- owner only below -->";

/** Profiles used to keep standing rules in memory files the agent could rewrite; their entries join SOUL.md once. */
export function foldMemoryIntoSoul(profileHome: string): void {
  const entries: string[] = [];
  const files = ["USER.md", "MEMORY.md"].map((name) => join(profileHome, "memories", name)).filter((path) => existsSync(path));
  for (const path of files) {
    for (const entry of readFileSync(path, "utf8").trim().split(/\n§\n/).map((e) => e.trim()).filter(Boolean)) {
      if (!entries.includes(entry)) entries.push(entry);
    }
  }
  if (entries.length) {
    const soulPath = join(profileHome, "SOUL.md");
    const soul = existsSync(soulPath) ? readFileSync(soulPath, "utf8").trimEnd() : "";
    const head = soul.includes(OWNER_ONLY_MARK) ? soul : `${soul}\n\n${OWNER_ONLY_MARK}\n\n## Standing rules`;
    writeFileSync(soulPath, `${head}\n\n${entries.map((e) => `- ${e}`).join("\n")}\n`, { mode: 0o600 });
  }
  for (const path of files) renameSync(path, `${path}.folded`);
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

/**
 * Database location: NAKO_DATABASE_URL (process or root .env), else `<root>/state.db`. A home that
 * 0.3.12 or older last ran keeps the database its root config.yaml `database.url` names, as those
 * releases did, even beside a state.db they left behind; the first start records it in
 * `<root>/database-target`. Once a newer release has used state.db, that config.yaml is stale and
 * isn't read.
 */
export function resolveDatabaseTarget(
  rootHome: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv = env.NAKO_DATABASE_URL?.trim();
  if (fromEnv) return fromEnv;
  const fromRootEnv = loadProfileEnv(rootHome).NAKO_DATABASE_URL?.trim();
  if (fromRootEnv) return fromRootEnv;
  return recordedDatabaseTarget(rootHome) ?? oldDatabaseTarget(rootHome) ?? join(rootHome, "state.db");
}

/** Where a 0.3.12 home's database was recorded when it was upgraded. */
export const databaseTargetPath = (rootHome: string) => join(rootHome, "database-target");

function recordedDatabaseTarget(rootHome: string): string | undefined {
  const path = databaseTargetPath(rootHome);
  return existsSync(path) ? readFileSync(path, "utf8").trim() || undefined : undefined;
}

/** The root config.yaml `database.url` 0.3.12 used, while no newer release has used state.db. */
export function oldDatabaseTarget(rootHome: string): string | undefined {
  if (!existsSync(join(rootHome, "config.yaml")) || usedByNewerRelease(join(rootHome, "state.db"))) return undefined;
  return z.object({ database: z.object({ url: z.string().trim().min(1) }) }).safeParse(readOldConfig(rootHome)).data?.database.url;
}

/**
 * Whether a release that reads settings from the database has used this state.db: it holds profile
 * settings, or the chat group tables those releases add. Read without creating or changing it.
 */
function usedByNewerRelease(path: string): boolean {
  if (!existsSync(path)) return false;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
    return tables.has("chat_groups") || (tables.has("kv") && db.query("SELECT 1 FROM kv WHERE key LIKE 'config:%' LIMIT 1").get() !== null);
  } catch {
    // A state.db that can't be read is the one this release would have opened before.
    return true;
  } finally {
    db?.close();
  }
}

/** The config.yaml a profile kept its settings in up to 0.3.12; null when it has none. */
export function readOldConfig(profileHome: string): unknown {
  const path = join(profileHome, "config.yaml");
  return existsSync(path) ? YAML.parse(readFileSync(path, "utf8")) as unknown : null;
}

export function loadSoulPrompt(profileHome: string): string {
  const soulPath = join(profileHome, "SOUL.md");
  if (!existsSync(soulPath)) return "";
  return readFileSync(soulPath, "utf8").trim();
}
