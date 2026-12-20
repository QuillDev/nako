import { z } from "zod";
import { defineModule, type ModuleActions } from "../api.ts";
import { CliBitwardenVault, findBwBinary, type BitwardenCredentials, type BitwardenVault } from "./vault.ts";

const serverUrl = z.string().trim().refine((value) => {
  if (!value) return true;
  const url = URL.parse(value);
  return Boolean(
    url &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) &&
    value.replace(/\/$/, "") === url.origin,
  );
}, "Enter an HTTPS origin without a path, or leave blank for Bitwarden Cloud");

const settings = z.object({
  client_id: z.string().min(1).nullable().default(null).meta({ label: "Client ID", kind: "secret" }),
  client_secret: z.string().min(1).nullable().default(null).meta({ label: "Client secret", kind: "secret" }),
  password: z.string().min(1).nullable().default(null).meta({ label: "Master password", kind: "secret" }),
  server_url: serverUrl.default("").meta({ label: "Server URL", kind: "text" }),
});

type Settings = z.output<typeof settings>;
type Actions = ModuleActions<Settings>;

export type BitwardenModuleOptions = {
  createVault?: (options: { rootHome: string; getCredentials: () => BitwardenCredentials }) => BitwardenVault;
  hasBinary?: () => boolean;
};

function readCredentials(ctx: Actions): BitwardenCredentials {
  const { client_id, client_secret, password, server_url } = ctx.settings;
  if (!client_id || !client_secret || !password) {
    throw new Error("Select Client ID, Client secret, and Master password secrets in Bitwarden settings");
  }
  const clientId = ctx.secret(client_id)?.trim();
  const clientSecret = ctx.secret(client_secret)?.trim();
  const masterPassword = ctx.secret(password);
  if (!clientId || !clientSecret || !masterPassword) {
    throw new Error("Bitwarden vault secrets are missing or empty");
  }
  return { clientId, clientSecret, password: masterPassword, serverUrl: server_url || undefined };
}

export function createBitwarden(options: BitwardenModuleOptions = {}) {
  const vaults = new Map<string, { key: string; vault: BitwardenVault }>();

  const vaultFor = (ctx: Actions): BitwardenVault => {
    const key = JSON.stringify([ctx.settings.client_id, ctx.settings.client_secret, ctx.settings.password, ctx.settings.server_url]);
    const existing = vaults.get(ctx.rootHome);
    if (existing && existing.key === key) return existing.vault;
    if (existing) {
      vaults.delete(ctx.rootHome);
      void existing.vault.close().catch(() => undefined);
    }
    const getCredentials = () => readCredentials(ctx);
    const vault = options.createVault
      ? options.createVault({ rootHome: ctx.rootHome, getCredentials })
      : new CliBitwardenVault({ rootHome: ctx.rootHome, getCredentials });
    vaults.set(ctx.rootHome, { key, vault });
    return vault;
  };

  const releaseVault = (rootHome: string, vault: BitwardenVault) => {
    if (vaults.get(rootHome)?.vault === vault) vaults.delete(rootHome);
    void vault.close().catch(() => undefined);
  };

  return defineModule({
    name: "bitwarden",
    title: "Bitwarden",
    settings,
    validate(ctx) {
      const { client_id, client_secret, password } = ctx.settings;
      if (!client_id || !client_secret || !password) {
        return "Select Client ID, Client secret, and Master password secrets";
      }
      try {
        readCredentials(ctx);
      } catch (error) {
        return error instanceof Error ? error.message : "Check Bitwarden vault secrets";
      }
      const hasBin = options.hasBinary ? options.hasBinary() : Boolean(findBwBinary());
      if (!hasBin) return "Install the Bitwarden CLI (bw) on the host";
      return null;
    },
    credentials: (ctx) => vaultFor(ctx),
    start: async (ctx) => {
      const vault = vaultFor(ctx);
      void vault.warm().catch(() => undefined);
      ctx.every(10 * 60_000, async () => {
        const config = await ctx.config();
        if (!config.modules?.bitwarden?.enabled) return;
        await vault.refresh().catch(() => undefined);
      });
      return {
        stop: () => releaseVault(ctx.rootHome, vault),
      };
    },
  });
}

export const bitwarden = createBitwarden();
