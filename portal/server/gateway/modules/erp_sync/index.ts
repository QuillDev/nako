import { z } from "zod";
import { defineModule, documentSettings, erpProvider, scheduleDocuments } from "../api.ts";

export const erpSync = defineModule({
  name: "erp_sync",
  title: "ERP Documents",
  settings: documentSettings.extend({
    erp_server: z.string().default("").meta({ label: "ERP server", kind: "text" }),
    erp_api_url: z.string().default("").meta({ label: "ERP API URL", kind: "text" }),
  }),
  start: async (ctx) => {
    scheduleDocuments(ctx, (env) => erpProvider(ctx.profileHome, {
      ...env,
      NAKO_ERP_TOKEN: ctx.env("NAKO_ERP_TOKEN"),
      NAKO_ERP_API_URL: ctx.env("NAKO_ERP_API_URL"),
      FMS_SESSION_COOKIE_NAME: ctx.env("FMS_SESSION_COOKIE_NAME"),
    }, { serverName: ctx.settings.erp_server, apiUrl: ctx.settings.erp_api_url }));
    return {};
  },
});
