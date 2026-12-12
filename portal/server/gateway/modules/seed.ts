import { existsSync } from "node:fs";
import { z } from "zod";
import { loadProfileEnv } from "../../../../agent/src/config/index.ts";
import { docIndexPath, resolveDocStoreRoot } from "../../../../agent/src/docs/index-reader.ts";
import { erpConfigured } from "../docs/sync-erp.ts";
import type { NakoRuntime } from "../runtime.ts";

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

/** Turns the Drive modules on, once, in profiles that used Drive before they were modules. */
async function seedLegacyDrive(runtime: NakoRuntime, profile: string): Promise<void> {
  const seeded = `drive-modules-seeded:${profile}`;
  if (await runtime.store.getKv(seeded)) return;
  const config = await runtime.config.get(profile);
  const docs = OldDocsSchema.parse(config.docs ?? {});
  const home = runtime.profileHome(profile);
  const env: Record<string, string | undefined> = { ...loadProfileEnv(home), ...process.env };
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
  if (Object.keys(seeds).length > 0) await runtime.config.update(profile, (draft) => { draft.modules = { ...draft.modules, ...seeds }; });
  await runtime.store.setKv(seeded, "1");
}

/** Split the combined switch once, including profiles already seeded by the previous release. */
export async function seedDriveModules(runtime: NakoRuntime): Promise<void> {
  for (const profile of runtime.profiles()) {
    const split = `doc-providers-split:${profile}`;
    if (await runtime.store.getKv(split)) continue;
    await seedLegacyDrive(runtime, profile);
    const home = runtime.profileHome(profile);
    const env = { ...loadProfileEnv(home), ...process.env };
    if ((await runtime.config.get(profile)).modules?.drive_sync) {
      await runtime.config.update(profile, ({ modules }) => {
        if (!modules?.drive_sync) return;
        const combined = modules.drive_sync;
        const { erp_server, erp_api_url, ...drive } = combined.settings ?? {};
        const configured = erp_server || erp_api_url || erpConfigured(home, env);
        if (!modules.erp_sync && configured) {
          modules.erp_sync = { enabled: combined.enabled, settings: combined.settings };
        }
        modules.drive_sync = { ...combined, settings: drive };
      });
    }
    await runtime.store.setKv(split, "1");
  }
}
