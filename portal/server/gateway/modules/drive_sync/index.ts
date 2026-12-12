/** Keeps a searchable local copy of Google Drive files and ERP docs; one switch covers both, as the sync it replaced did. */
import { z } from "zod";
import { defineModule, hasDocSyncConfigured, type ModuleActions, runDocSyncCycle } from "../api.ts";

const Settings = z.object({
  interval_seconds: z.number().min(15).default(120).meta({ label: "Check every (seconds)", kind: "number" }),
  erp_server: z.string().default("").meta({ label: "ERP server", kind: "text" }),
  erp_api_url: z.string().default("").meta({ label: "ERP API URL", kind: "text" }),
  alert_target: z.string().default("portal:inbox").meta({ label: "Send alerts to", kind: "text" }),
});
type Settings = z.output<typeof Settings>;

const ENV = ["NAKO_DOC_STORE", "NAKO_ERP_TOKEN", "NAKO_ERP_API_URL", "FMS_SESSION_COOKIE_NAME"];

/** One sync of Drive and ERP docs together; a profile with nothing to sync is left alone. */
export async function syncDocs(ctx: Pick<ModuleActions<Settings>, "profileHome" | "settings" | "env" | "post">, run = runDocSyncCycle): Promise<void> {
  const env = Object.fromEntries(ENV.map((name) => [name, ctx.env(name)]));
  const { erp_server: erpServerName, erp_api_url: erpApiUrl } = ctx.settings;
  if (!hasDocSyncConfigured(ctx.profileHome, { env, erpServerName })) return;
  const { alert } = await run({ profileHome: ctx.profileHome, env, erpServerName, erpApiUrl });
  if (!alert) return;
  const target = ctx.settings.alert_target.trim() || "portal:inbox";
  await ctx.post(target, alert.message).catch((error: unknown) => console.error(`docs: couldn't send the sync alert to ${target}:`, error));
}

export const driveSync = defineModule({
  name: "drive_sync",
  title: "Google Drive Document Sync",
  settings: Settings,
  start: async (ctx) => {
    ctx.every(ctx.settings.interval_seconds * 1000, () => syncDocs(ctx));
    return {};
  },
});
