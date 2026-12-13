/**
 * One-time upgrades of the data older releases left behind, run in order before anything else
 * reads it, so any supported release can update straight to this one. Each step records that it
 * ran, keeps what it finds in place where an older release still reads it (for a rollback), and
 * never overwrites a setting the user already has. The oldest release this upgrades from is 0.3.12.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { databaseTargetPath, getProfileHome, listProfiles, loadProfileEnv, oldDatabaseTarget, pickActiveConfig, readOldConfig, slackSettings } from "../../../agent/src/config/index.ts";
import { docIndexPath, resolveDocStoreRoot } from "../../../agent/src/docs/index-reader.ts";
import { desktopManager } from "./desktops/reaper.ts";
import { prefixedStore, queueMarked } from "./modules/host.ts";
import { legacyErp, WatchSchema } from "./modules/index.ts";
import type { NakoRuntime } from "./runtime.ts";

type Env = Record<string, string | undefined>;

/**
 * Records the database a 0.3.12 home used, before anything opens it, so a later edit or removal of
 * the old config.yaml can't move Nako to another database. Kept out of .env, where tools would see
 * a Postgres password, and written whole or not at all.
 */
export function recordDatabaseTarget(root: string, env: Env = process.env): void {
  if (env.NAKO_DATABASE_URL?.trim() || loadProfileEnv(root).NAKO_DATABASE_URL?.trim() || existsSync(databaseTargetPath(root))) return;
  const target = oldDatabaseTarget(root);
  if (!target) return;
  const temp = `${databaseTargetPath(root)}.${process.pid}.tmp`;
  writeFileSync(temp, `${target}\n`, { mode: 0o600 });
  renameSync(temp, databaseTargetPath(root));
}

const envList = (value: string | undefined) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** A step runs once per profile; `profiles` says which ones it covers. */
type Step = {
  /** The kv row that says the step ran for a profile. */
  done: (profile: string) => string;
  profiles: "all" | "serving";
  run: (runtime: NakoRuntime, profile: string, env: Env) => Promise<void>;
};

/** The doc settings from before doc sync was a module. */
const OldDocsSchema = z.object({
  sync_enabled: z.boolean().optional(),
  sync_interval_seconds: z.number().positive().optional(),
  comment_watch_interval_seconds: z.number().positive().optional(),
  erp_server: z.string().optional(),
  erp_api_url: z.string().optional(),
  alert_target: z.string().optional(),
}).catch({});

const atLeast = (least: number, seconds: number | undefined) => (seconds === undefined ? {} : { interval_seconds: Math.max(least, seconds) });

/** Where profile settings were when upgrades first ran on this database: "yaml" or "database". */
const CONFIG_SOURCE = "upgrade:config-source";

/** In order; a step's `done` key never changes once released, so a finished step never runs again. */
const STEPS: Step[] = [
  {
    // Up to 0.3.12 each profile kept its settings in config.yaml. A database that held any profile's
    // settings before the first upgrade moved already, and its config.yaml files are stale even
    // where the user cleared a setting since.
    done: (profile) => `upgrade:config-yaml:${profile}`,
    profiles: "all",
    run: async (runtime, profile) => {
      if (await runtime.store.getKv(CONFIG_SOURCE) !== "yaml" || await runtime.config.has(profile)) return;
      const raw = readOldConfig(runtime.profileHome(profile));
      if (raw && typeof raw === "object") await runtime.config.set(profile, pickActiveConfig(raw));
    },
  },
  {
    // Who may talk to Nako came from .env and the Slack config before it was in the database.
    done: (profile) => `upgrade:access:${profile}`,
    profiles: "serving",
    run: async (runtime, profile, env) => runtime.access.seed(profile, {
      "slack-users": envList(env.SLACK_ALLOWED_USERS),
      "slack-admins": slackSettings(await runtime.config.get(profile)).adminUsers,
      "discord-users": envList(env.DISCORD_ALLOWED_USERS),
      "discord-owners": envList(env.DISCORD_OWNER_USERS),
    }),
  },
  {
    // The review scripts' open watches and first reviews, which the review module took over.
    done: (profile) => `module:review:${profile}:imported`,
    profiles: "all",
    run: async (runtime, profile) => {
      const read = (dir: string): unknown => {
        const file = join(runtime.profileHome(profile), "state", dir, "state.json");
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      };
      const { open } = z.object({ open: z.array(WatchSchema).default([]) }).parse(read("review-followups"));
      const { reviewed } = z.object({ reviewed: z.record(z.string(), z.object({ head: z.string(), at: z.number(), session: z.string().nullable() })).default({}) }).parse(read("github-webhook"));
      // The review module's own rows: `watch:<repo>#<pr>` and `reviewed:<repo>#<pr>`.
      const store = prefixedStore(runtime.store, `module:review:${profile}:`);
      const missing = async (key: string, value: unknown) => { if (!(await store.get(key))) await store.set(key, value); };
      for (const watch of open) await missing(`watch:${watch.repo}#${watch.pr}`, watch);
      for (const [key, value] of Object.entries(reviewed)) await missing(`reviewed:${key}`, value);
    },
  },
  {
    // Profiles that used Drive before it was a module get both Drive modules on, once.
    done: (profile) => `drive-modules-seeded:${profile}`,
    profiles: "all",
    run: async (runtime, profile) => {
      const config = await runtime.config.get(profile);
      const docs = OldDocsSchema.parse(config.docs ?? {});
      const home = runtime.profileHome(profile);
      const env: Env = { ...loadProfileEnv(home), ...process.env };
      const watched = z.array(z.unknown()).parse(JSON.parse((await runtime.store.getKv(`comment_watch:${profile}:files`)) ?? "[]"));
      const syncOff = docs.sync_enabled === false || env.NAKO_DOC_SYNC === "0" || env.NAKO_DOC_SYNC === "false";
      const seeds: NonNullable<typeof config.modules> = {};
      if (!config.modules?.drive_comments && watched.length > 0) {
        seeds.drive_comments = { enabled: true, settings: atLeast(30, docs.comment_watch_interval_seconds) };
      }
      if (!config.modules?.drive_sync && !syncOff && existsSync(docIndexPath(resolveDocStoreRoot(home, env)))) {
        seeds.drive_sync = {
          enabled: true,
          settings: {
            ...atLeast(15, docs.sync_interval_seconds),
            ...(docs.erp_server ? { erp_server: docs.erp_server } : {}),
            ...(docs.erp_api_url ? { erp_api_url: docs.erp_api_url } : {}),
            ...(docs.alert_target?.trim() ? { alert_target: docs.alert_target.trim() } : {}),
          },
        };
      }
      if (Object.keys(seeds).length > 0) await runtime.config.update(profile, (draft) => { draft.modules = { ...seeds, ...draft.modules }; });
    },
  },
  {
    // The old Drive timer also pulled ERP documents. Keep both original entries for rollback.
    done: (profile) => `upgrade:erp-module:${profile}`,
    profiles: "all",
    run: async (runtime, profile, env) => {
      const config = await runtime.config.get(profile);
      if (config.modules?.erp) return;
      const drive = config.modules?.drive_sync;
      const { server, docs, apiUrl } = legacyErp(config, runtime.profileHome(profile), env);
      if (!server?.url && !(drive && docs)) return;
      const sync_enabled = Boolean(docs && drive?.enabled);
      const mcp_enabled = Boolean(server?.url && server.enabled !== false);
      const { interval_seconds, alert_target } = drive?.settings ?? {};
      await runtime.config.update(profile, (draft) => {
        draft.modules ??= {};
        draft.modules.erp ??= {
          enabled: sync_enabled || mcp_enabled,
          settings: { api_url: apiUrl, mcp_enabled, sync_enabled, interval_seconds, alert_target },
        };
      });
    },
  },
  {
    // Releases before modules ran Slack for the profile they served whenever it had tokens.
    done: (profile) => `slack-module-seeded:${profile}`,
    profiles: "serving",
    run: async (runtime, profile, env) => {
      if (!env.SLACK_BOT_TOKEN || !env.SLACK_APP_TOKEN) return;
      await runtime.config.update(profile, (draft) => { draft.modules = { slack: { enabled: true }, ...draft.modules }; });
    },
  },
  {
    // The same for Discord.
    done: (profile) => `discord-module-seeded:${profile}`,
    profiles: "serving",
    run: async (runtime, profile, env) => {
      if (!env.DISCORD_BOT_TOKEN) return;
      await runtime.config.update(profile, (draft) => { draft.modules = { discord: { enabled: true }, ...draft.modules }; });
    },
  },
  {
    // The old default root is shared. Its desktops don't opt every new profile in.
    done: (profile) => `upgrade:desktops-module:${profile}`,
    profiles: "all",
    run: async (runtime, profile) => {
      const config = await runtime.config.get(profile);
      if (config.modules?.desktops) return;
      if (!config.desktops && (profile !== "default" || !desktopManager(config, runtime.rootHome).names().length)) return;
      await runtime.config.update(profile, (draft) => { draft.modules = { desktops: { enabled: true }, ...draft.modules }; });
    },
  },
];

/**
 * Runs the steps not yet done, in order, before modules start. A step that fails stays undone and
 * runs again on the next start; the steps after it still run for the other profiles, and the
 * start then fails, so a handover leaves the older release serving. `env` is the served profile's
 * environment; without it (a CLI command) the steps that turn on what that profile ran wait for
 * the gateway's start.
 */
export async function upgrade(runtime: NakoRuntime, env?: Env): Promise<void> {
  if (!(await runtime.store.getKv(CONFIG_SOURCE))) {
    const moved = (await runtime.store.kvWithPrefix("config:")).some((row) => row.key.startsWith("config:"));
    await runtime.store.setKv(CONFIG_SOURCE, moved ? "database" : "yaml");
  }
  const failed: string[] = [];
  for (const profile of listProfiles(runtime.rootHome)) {
    const serving = env !== undefined && profile === runtime.profile;
    for (const [index, step] of STEPS.entries()) {
      if (step.profiles === "serving" && !serving) continue;
      if (await runtime.store.getKv(step.done(profile))) continue;
      try {
        await step.run(runtime, profile, serving ? env : loadProfileEnv(getProfileHome(profile, runtime.rootHome)));
        await runtime.store.setKv(step.done(profile), String(Date.now()));
      } catch (error) {
        failed.push(`${profile} step ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
  }
  if (failed.length > 0) throw new Error(`upgrade: ${failed.join("; ")}`);
}

const OldOutboxSchema = z.object({ home: z.string(), text: z.string(), marker: z.string(), ids: z.array(z.string()) });

/**
 * Drive comment messages a release before modules saved but hadn't sent yet go to the module's
 * outbox under their old marker, so each one reaches its thread once. Runs once the older release
 * stopped writing them: after a handover took ingress, before the modules start.
 */
export async function upgradeDriveOutbox(runtime: NakoRuntime): Promise<void> {
  for (const profile of listProfiles(runtime.rootHome)) {
    const prefix = `comment_watch:${profile}:outbox:`;
    for (const row of (await runtime.store.kvWithPrefix(prefix)).filter((r) => r.key.startsWith(prefix))) {
      const file = row.key.slice(prefix.length);
      const entry = OldOutboxSchema.parse(JSON.parse(row.value));
      await queueMarked(runtime.store, { module: "drive_comments", profile, session: entry.home, text: entry.text, marker: entry.marker, since: Date.now() });
      const seenKey = `comment_watch:${profile}:seen:${file}`;
      const seen = z.array(z.string()).parse(JSON.parse((await runtime.store.getKv(seenKey)) ?? "[]"));
      await runtime.store.setKv(seenKey, JSON.stringify([...new Set([...seen, ...entry.ids])].toSorted()));
      await runtime.store.deleteKv(row.key);
    }
  }
}
