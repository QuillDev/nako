import { z } from "zod";
import {
  assertDesktopAccess,
  defineModule,
  defineTool,
  desktopManager,
  lockSeat,
  privateAccess,
  privateHost,
  protectedSeat,
  sharedGeneration,
  withPrivateDesktop,
  type ModuleActions,
  type ToolContext,
} from "../api.ts";
import { SignInCdp } from "./cdp.ts";
import { runSignInFlow, type SignInResult } from "./flows.ts";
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

const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const targetUrl = z.string().trim().url().refine((value) => {
  const url = URL.parse(value);
  return Boolean(
    url &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))),
  );
}, "Target URL must use https (or localhost http for local testing)");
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

function assertOwnerCall(call: ToolContext): void {
  if (call.accountId !== "default" || call.restricted || call.coworker || call.coworkerAccess || call.work || call.checkJob) {
    throw new Error("Bitwarden is only available in owner chats.");
  }
}

function noticeFor(result: SignInResult): string {
  if (result.status === "signed_in" || result.status === "already_signed_in") {
    return result.account ? `Signed in as ${result.account}.` : "Signed in.";
  }
  if (result.status === "needs_user_action") {
    return result.message;
  }
  return "Sign-in did not complete.";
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
    prompt: (_, chat) => {
      if (chat.source === "portal" && chat.chatId?.startsWith("skydive-")) return;
      return "Bitwarden is enabled for desktop browser sign-ins. Call bitwarden_list_logins (you can open the desktop in parallel) to pick the account, then call bitwarden_sign_in for passwords, TOTP and saved passkeys. Keep credentials in the module. Verify the destination account. A pending passkey is not a request for owner approval.";
    },
    tools: (ctx) => [
      defineTool({
        name: "bitwarden_list_logins",
        description:
          "List matching Bitwarden login accounts and their supported sign-in methods (password, totp, passkey) without returning any secrets. Uses cached metadata by default; set refresh=true to sync the vault first.",
        parameters: z.strictObject({
          query: z.string().trim().max(200).optional().describe("Site URL, domain, account email, or item name (e.g. google.com, youtube.com, acme.okta.com)."),
          refresh: z.boolean().default(false).describe("Sync the Bitwarden vault before listing logins."),
        }),
        execute: async ({ query, refresh }, call) => {
          assertOwnerCall(call);
          const config = await ctx.config();
          if (!config.modules?.bitwarden?.enabled) return { error: "Bitwarden is off" };
          const vault = vaultFor(ctx);
          return vault.listLogins({ query, refresh });
        },
      }),
      defineTool({
        name: "bitwarden_sign_in",
        description:
          "Sign in to a website on a named desktop using a Bitwarden login item from bitwarden_list_logins. Checks origin and account, fills saved password/TOTP or selects a matching site passkey sign-in with the official Bitwarden Chrome extension. The provider handles key selection and verification. Check the reason on needs_user_action; do not retry a pending passkey or assume the owner must approve it.",
        parameters: z.strictObject({
          desktop: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/).describe("Named desktop to sign in on (opened with the desktop tool)."),
          item_id: z.string().trim().regex(ITEM_ID_RE, "Invalid Bitwarden item ID").describe("Bitwarden login item ID from bitwarden_list_logins."),
          url: targetUrl.optional().describe("Target HTTPS URL to open before signing in (e.g. https://www.youtube.com/). Omit to sign in on the current tab."),
          account: z.string().trim().min(1).max(200).optional().describe("Expected account email/username to verify before autofill and after sign-in. Defaults to the Bitwarden item's username."),
          timeout_s: z.number().int().min(5).max(120).default(30).describe("Maximum seconds for the automated portion."),
        }),
        execute: async ({ desktop, item_id, url, account, timeout_s }, call) => {
          assertOwnerCall(call);
          const config = await ctx.config();
          if (!config.modules?.bitwarden?.enabled) return { error: "Bitwarden is off" };
          if (!config.modules?.desktops?.enabled) return { error: "Desktops is off" };

          const manager = desktopManager(config, ctx.rootHome);
          const desk = manager.read(desktop);
          if (!desk) return { error: `No desktop "${desktop}"; open it with the desktop tool first.` };
          await assertDesktopAccess(desk, call.sessionId, ctx.chatLiveness, manager);
          manager.touch(desktop, call);

          const vault = vaultFor(ctx);
          const viewer = manager.viewerUrl(desk);
          const timeoutMs = timeout_s * 1000;

          const runOnDesktop = async (signal: AbortSignal | undefined, assertHold: () => void): Promise<SignInResult> => {
            const cdp = new SignInCdp(`http://127.0.0.1:${desk.cdpPort}`, signal);
            try {
              await cdp.waitUntilReachable(Math.min(10_000, timeoutMs));
              assertHold();
              return await runSignInFlow({
                cdp,
                vault,
                itemId: item_id,
                url,
                account,
                viewer,
                timeoutMs,
                assertHold,
              });
            } finally {
              cdp.close();
            }
          };

          const held = privateAccess(manager, desk, call.sessionId);
          if (held) {
            return runOnDesktop(call.signal, () => {
              const now = manager.read(desktop);
              if (!now || now.instance !== desk.instance || !held.check()) throw new Error("Desktop hold lost");
            });
          }

          if (protectedSeat(desk) && privateHost(manager)) {
            let outcome: SignInResult | null = null;
            let failure: Error | null = null;
            const handoff = await withPrivateDesktop(manager, desk, {
              sessionId: call.sessionId,
              label: "Signing in…",
              signal: call.signal ?? new AbortController().signal,
              run: async ({ signal, check }) => {
                try {
                  outcome = await runOnDesktop(signal, () => {
                    const now = manager.read(desktop);
                    if (!now || now.instance !== desk.instance || !check()) throw new Error("Desktop privacy hold lost");
                  });
                  return noticeFor(outcome);
                } catch (err) {
                  failure = err instanceof Error ? err : new Error(String(err));
                  return "Sign-in failed.";
                }
              },
            });
            if (outcome) return outcome;
            if (failure) return { error: (failure as Error).message };
            return { error: handoff.error ?? "Private desktop hold unavailable." };
          }

          const generation = sharedGeneration(desk);
          const release = lockSeat(manager, desk);
          try {
            return await runOnDesktop(call.signal, () => {
              const now = manager.read(desktop);
              if (!now || now.instance !== desk.instance || sharedGeneration(now) !== generation) {
                throw new Error("Desktop changed during sign-in");
              }
            });
          } finally {
            release?.();
          }
        },
      }),
    ],
    start: async (ctx) => {
      const vault = vaultFor(ctx);
      void vault.warm().catch(() => undefined);
      ctx.every(10 * 60_000, async () => {
        const config = await ctx.config();
        if (!config.modules?.bitwarden?.enabled) return;
        await vault.refresh().catch(() => undefined);
      });
      return {
        stop() {
          releaseVault(ctx.rootHome, vault);
        },
      };
    },
  });
}

export const bitwarden = createBitwarden();
