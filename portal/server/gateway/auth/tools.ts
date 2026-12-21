/** Owner-only Nakopass sign-in and registration on hosted desktops. */
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { assertDesktopAccess, type ChatLiveness, type Desktop, type DesktopManager } from "../desktops/manager.ts";
import { hasDesktopGrant, lockSeat, privateAccess, privateHost, protectedSeat, sharedGeneration } from "../desktops/privacy.ts";
import { desktopManager } from "../desktops/reaper.ts";
import { withPrivateDesktop } from "../desktops/viewer.ts";
import { SignInCdp } from "./cdp.ts";
import { accountsMatch, runSignInFlow, type SignInResult } from "./flows.ts";
import { registerPasskeyFlow, signInPasskeyFlow, type PasskeyRegisterResult, type PasskeySignInResult } from "./passkeys.ts";
import { LoginStore } from "./logins-store.ts";
import { isAllowedPasskeyUrl, NAKO_PROVIDER_ID, PASSKEY_PREFIX, PasskeyStore } from "./passkeys-store.ts";
import { filterLogins, type LoginSummary } from "./providers.ts";

const desktopName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);
const providerId = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const loginIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, "Invalid login ID");

const signInUrl = z.string().trim().url().refine((value) => {
  const url = URL.parse(value);
  return Boolean(
    url &&
    (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))),
  );
}, "Target URL must use https (or localhost http for local testing)");

const registerUrl = z.string().trim().url().refine(
  (value) => isAllowedPasskeyUrl(value).ok,
  "Target URL must use https (or http://localhost for local testing)",
);

const passkeyName = z.string().trim().regex(
  /^PASSKEY_[A-Za-z0-9_]{1,56}$/,
  `Passkey name must start with ${PASSKEY_PREFIX} and use letters, digits and _ (up to 64 chars)`,
);

function assertOwnerCall(call: ToolContext): void {
  if (call.accountId !== "default" || call.restricted || call.coworker || call.coworkerAccess || call.work || call.checkJob) {
    throw new Error("Browser sign-in tools are only available in owner chats.");
  }
}

export type BrowserAuthDeps = {
  rootHome: string;
  vault?: SecretsVault;
  getConfig: () => Promise<AppConfig | undefined>;
  chats?: Pick<ChatLiveness, "live">;
};

type DesktopRunOutcome<T> = T | { error: string };

function assertDivePaused(manager: DesktopManager, desk: Desktop, call: ToolContext) {
  if (call.platform === "portal" && call.chatId?.startsWith("skydive-") && !hasDesktopGrant(manager, desk, call.sessionId)) {
    throw new Error("Pause Dive with skydive_control in private mode before using sign-in tools on this desktop.");
  }
}

async function runOnDesktop<T>(opts: {
  manager: DesktopManager;
  desk: Desktop;
  desktop: string;
  label: string;
  requireTaskDesktop: boolean;
  call: ToolContext;
  timeoutMs: number;
  run: (cdp: SignInCdp, assertHold: () => void) => Promise<T>;
  notice: (result: T) => string;
}): Promise<DesktopRunOutcome<T>> {
  const { manager, desk, desktop, label, requireTaskDesktop, call, timeoutMs, run, notice } = opts;
  if (requireTaskDesktop && (desk.name === "main" || desk.pinned)) {
    return { error: "Nako passkeys cannot run on the main or pinned desktop; use a task desktop." };
  }

  const execute = async (signal: AbortSignal | undefined, assertHold: () => void): Promise<T> => {
    const cdp = new SignInCdp(`http://127.0.0.1:${desk.cdpPort}`, signal);
    try {
      await cdp.waitUntilReachable(Math.min(10_000, timeoutMs));
      const check = () => {
        assertHold();
        assertDivePaused(manager, desk, call);
      };
      check();
      return await run(cdp, check);
    } finally {
      cdp.close();
    }
  };

  const held = privateAccess(manager, desk, call.sessionId);
  if (held) {
    return execute(call.signal, () => {
      const now = manager.read(desktop);
      if (!now || now.instance !== desk.instance || !held.check()) throw new Error("Desktop hold lost");
    });
  }

  if (protectedSeat(desk) && privateHost(manager)) {
    let outcome: T | null = null;
    let failure: Error | null = null;
    const handoff = await withPrivateDesktop(manager, desk, {
      sessionId: call.sessionId,
      label,
      signal: call.signal ?? new AbortController().signal,
      run: async ({ signal, check }) => {
        try {
          outcome = await execute(signal, () => {
            const now = manager.read(desktop);
            if (!now || now.instance !== desk.instance || !check()) throw new Error("Desktop privacy hold lost");
          });
          return notice(outcome);
        } catch (err) {
          failure = err instanceof Error ? err : new Error(String(err));
          return "Sign-in failed.";
        }
      },
    });
    if (outcome !== null) return outcome;
    if (failure) return { error: (failure as Error).message };
    return { error: handoff.error ?? "Private desktop hold unavailable." };
  }

  if (requireTaskDesktop && privateHost(manager)) {
    return { error: `Desktop "${desktop}" does not support a private hold; stop and restart it or use a fresh task desktop.` };
  }

  const generation = sharedGeneration(desk);
  const release = lockSeat(manager, desk);
  try {
    return await execute(call.signal, () => {
      const now = manager.read(desktop);
      if (!now || now.instance !== desk.instance || sharedGeneration(now) !== generation) {
        throw new Error("Desktop changed during sign-in");
      }
    });
  } finally {
    release?.();
  }
}

async function resolveDesktop(
  deps: BrowserAuthDeps,
  desktop: string,
  call: ToolContext,
): Promise<{ manager: DesktopManager; desk: Desktop } | { error: string }> {
  const config = await deps.getConfig();
  if (!config?.modules?.desktops?.enabled) return { error: "Desktops is off" };
  const manager = desktopManager(config, deps.rootHome);
  const desk = manager.read(desktop);
  if (!desk) return { error: `No desktop "${desktop}"; open it with the desktop tool first.` };
  await assertDesktopAccess(desk, call.sessionId, deps.chats, manager);
  assertDivePaused(manager, desk, call);
  manager.touch(desktop, call);
  return { manager, desk };
}

type CredentialProvider = PasskeyStore | LoginStore;

const providerUnavailable = "Desktop sign-in uses Nakopass only. Call browser_list_logins without a provider filter to see available logins and passkeys.";

function activeProviders(passkeyStore: PasskeyStore | null, loginStore: LoginStore): CredentialProvider[] {
  const providers: CredentialProvider[] = [];
  if (passkeyStore) providers.push(passkeyStore);
  if (loginStore.exists()) providers.push(loginStore);
  return providers;
}

async function listAcrossProviders(
  providers: readonly CredentialProvider[],
  options: { query?: string },
): Promise<{
  logins: LoginSummary[];
  total: number;
  cached: boolean;
  synced_at: number | null;
  errors: Array<{ provider: string; message: string }>;
}> {
  const settled = await Promise.allSettled(providers.map(async (p) => ({
    provider: p,
    result: await p.listLogins(options),
  })));
  const combined: LoginSummary[] = [];
  const errors: Array<{ provider: string; message: string }> = [];
  let cached = true;
  let syncedAt: number | null = null;
  for (let i = 0; i < settled.length; i++) {
    const item = settled[i]!;
    const provider = providers[i]!;
    if (item.status === "rejected") {
      errors.push({
        provider: provider.id,
        message: item.reason instanceof Error ? item.reason.message : String(item.reason),
      });
      continue;
    }
    const { result } = item.value;
    if (!result.cached) cached = false;
    if (result.synced_at !== null && (syncedAt === null || result.synced_at > syncedAt)) {
      syncedAt = result.synced_at;
    }
    combined.push(...result.logins);
  }
  const { logins, total } = filterLogins(combined, options.query);
  return { logins, total, cached, synced_at: syncedAt, errors };
}

function signInNotice(result: SignInResult | PasskeySignInResult | { status: string; message?: string; account?: string | null }): string {
  if (result.status === "signed_in" || result.status === "already_signed_in") {
    return "account" in result && result.account ? `Signed in as ${result.account}.` : "Signed in.";
  }
  if (result.status === "needs_user_action" && result.message) return result.message;
  return "Sign-in did not complete.";
}

type ResolvedTarget =
  | { ok: true; provider: CredentialProvider; loginId: string }
  | {
      ok: false;
      result: {
        status: "not_found" | "ambiguous" | "failed";
        reason: string;
        url: string;
        candidates?: LoginSummary[];
        message: string;
      };
    };

function resolveByLoginId(
  providers: readonly CredentialProvider[],
  passkeyStore: PasskeyStore | null,
  loginStore: LoginStore,
  requestedProvider: string | undefined,
  loginId: string,
  url: string,
): ResolvedTarget {
  if (requestedProvider) {
    const chosen = providers.find((p) => p.id === requestedProvider);
    if (!chosen) {
      return {
        ok: false,
        result: {
          status: "failed",
          reason: "provider_unavailable",
          url,
          message: providerUnavailable,
        },
      };
    }
    return { ok: true, provider: chosen, loginId };
  }

  if (loginId.startsWith(PASSKEY_PREFIX) && passkeyStore?.get(loginId)) {
    return { ok: true, provider: passkeyStore, loginId };
  }

  if (loginStore.exists() && loginStore.get(loginId)) {
    return { ok: true, provider: loginStore, loginId };
  }

  return {
    ok: false,
    result: {
      status: "not_found",
      reason: "login_not_found",
      url,
      message: `No Nakopass login or passkey found for "${loginId}".`,
    },
  };
}

async function resolveByHost(
  providers: readonly CredentialProvider[],
  requestedProvider: string | undefined,
  host: string,
  account: string | undefined,
  url: string,
): Promise<ResolvedTarget> {
  const pool = requestedProvider ? providers.filter((p) => p.id === requestedProvider) : providers;
  if (requestedProvider && pool.length === 0) {
    return {
      ok: false,
      result: {
        status: "failed",
        reason: "provider_unavailable",
        url,
        message: providerUnavailable,
      },
    };
  }

  const { logins } = await listAcrossProviders(pool, { query: host });
  const candidates = account
    ? logins.filter((item) => accountsMatch(item.username, account))
    : logins;

  if (candidates.length === 0) {
    return {
      ok: false,
      result: {
        status: "not_found",
        reason: "login_not_found",
        url,
        message: `No saved login or passkey found for ${host}${account ? ` (${account})` : ""}.`,
      },
    };
  }
  if (candidates.length === 1 && candidates[0]) {
    const pick = candidates[0];
    const chosen = pool.find((p) => p.id === pick.provider);
    if (chosen) return { ok: true, provider: chosen, loginId: pick.id };
  }

  // A single login can use a matching saved passkey, password or authenticator code.
  const loginsForSite = candidates.filter((c) => c.provider !== NAKO_PROVIDER_ID);
  const passkeys = candidates.filter((c) => c.provider === NAKO_PROVIDER_ID);
  if (
    loginsForSite.length === 1 &&
    loginsForSite[0] &&
    passkeys.length > 0 &&
    passkeys.every((c) => accountsMatch(c.username, loginsForSite[0]?.username))
  ) {
    const pick = loginsForSite[0];
    const chosen = pool.find((p) => p.id === pick.provider);
    if (chosen) return { ok: true, provider: chosen, loginId: pick.id };
  }

  return {
    ok: false,
    result: {
      status: "ambiguous",
      reason: "multiple_logins",
      url,
      candidates,
      message: `Multiple logins match ${host}; specify provider and login_id (or account).`,
    },
  };
}

function verifyNakoAccount(
  entry: { name: string; record: { account: string | null; userName?: string } },
  account: string | undefined,
  url: string,
): { ok: true } | { ok: false; result: PasskeySignInResult } {
  if (!account) return { ok: true };
  const matches = accountsMatch(entry.record.account, account) || accountsMatch(entry.record.userName, account);
  if (matches) return { ok: true };
  return {
    ok: false,
    result: {
      status: "failed",
      credential_provider: NAKO_PROVIDER_ID,
      url,
      reason: "account_mismatch",
      message: `Passkey ${entry.name} belongs to ${entry.record.account ?? entry.record.userName ?? "another account"}, not ${account}.`,
    },
  };
}

export function createBrowserAuthTools(deps: BrowserAuthDeps): RegisteredTool[] {
  const passkeyStore = deps.vault ? new PasskeyStore(deps.vault) : null;
  const loginStore = new LoginStore(deps.rootHome);

  const listLogins = defineTool({
    name: "browser_list_logins",
    description:
      "List saved Nakopass logins and passkeys without returning secrets or private keys.",
    parameters: z.strictObject({
      query: z.string().trim().max(200).optional().describe("Site URL, domain, account email, or item name (e.g. google.com, youtube.com, acme.okta.com)."),
      provider: providerId.optional().describe("Omit to search both Nakopass passwords and saved passkeys."),
    }),
    execute: async ({ query, provider }, call) => {
      assertOwnerCall(call);
      const providers = activeProviders(passkeyStore, loginStore);
      const selected = provider ? providers.filter((p) => p.id === provider) : providers;
      if (provider && selected.length === 0) {
        return {
          error: providerUnavailable,
          providers: providers.map((p) => ({ id: p.id, title: p.title })),
        };
      }
      const { logins, total, cached, synced_at, errors } = await listAcrossProviders(selected, { query });
      return {
        providers: providers.map((p) => ({ id: p.id, title: p.title })),
        logins,
        total,
        cached,
        synced_at,
        ...(errors.length > 0 ? { errors } : {}),
      };
    },
  });

  const signIn = defineTool({
    name: "browser_sign_in",
    description:
      "Sign in on a named desktop using a Nakopass login or passkey from browser_list_logins. Verifies exact origin and account before filling passwords, TOTP, or passkeys, and automatically uses a matching Nako passkey on task desktops when available. Check reason on needs_user_action; do not retry a pending passkey or assume the owner must approve it.",
    parameters: z.strictObject({
      desktop: desktopName.describe("Named desktop to sign in on (opened with the desktop tool)."),
      provider: providerId.optional().describe("Credential provider ID from browser_list_logins (e.g. 'nakopass' for passwords and TOTP, 'nako' for passkeys)."),
      login_id: loginIdSchema.optional().describe("Login ID or PASSKEY_* name from browser_list_logins. Omit to auto-match a unique login for url or the current tab."),
      url: signInUrl.optional().describe("Target HTTPS URL to open before signing in (e.g. https://www.youtube.com/). Omit to sign in on the current tab."),
      account: z.string().trim().min(1).max(200).optional().describe("Expected account email/username to disambiguate or verify before autofill and after sign-in."),
      selector: z.string().trim().min(1).max(300).optional().describe("Optional CSS selector for a passkey sign-in button."),
      click_text: z.string().trim().min(1).max(120).optional().describe("Optional visible button text for a passkey sign-in button."),
      timeout_s: z.number().int().min(5).max(120).default(30).describe("Maximum seconds for the automated portion."),
    }),
    execute: async ({ desktop, provider, login_id, url, account, selector, click_text, timeout_s }, call) => {
      assertOwnerCall(call);
      const resolvedDesk = await resolveDesktop(deps, desktop, call);
      if ("error" in resolvedDesk) return resolvedDesk;
      const { manager, desk } = resolvedDesk;
      const providers = activeProviders(passkeyStore, loginStore);
      const viewer = manager.viewerUrl(desk);
      const timeoutMs = timeout_s * 1000;

      // Resolve target login up front when login_id or url is provided.
      let target: ResolvedTarget | null = null;
      if (login_id) {
        target = resolveByLoginId(providers, passkeyStore, loginStore, provider, login_id, url ?? "");
      } else if (url) {
        const host = URL.parse(url)?.hostname.toLowerCase();
        if (host) target = await resolveByHost(providers, provider, host, account, url);
      }
      if (target && !target.ok) return target.result;

      const requireTaskDesktop = target?.provider.id === NAKO_PROVIDER_ID || provider === NAKO_PROVIDER_ID;

      return runOnDesktop({
        manager,
        desk,
        desktop,
        label: "Signing in…",
        requireTaskDesktop,
        call,
        timeoutMs,
        run: async (cdp, assertHold) => {
          let chosen: { provider: CredentialProvider; loginId: string };
          if (target) {
            chosen = { provider: target.provider, loginId: target.loginId };
          } else {
            await cdp.connect();
            const curUrl = await cdp.currentUrl();
            const host = URL.parse(curUrl)?.hostname.toLowerCase();
            if (!host) {
              return { status: "not_found" as const, reason: "missing_selector", url: curUrl, message: "Specify login_id or url, or open a site on the desktop first." };
            }
            const resolved = await resolveByHost(providers, provider, host, account, curUrl);
            if (!resolved.ok) return resolved.result;
            chosen = { provider: resolved.provider, loginId: resolved.loginId };
          }

          if (chosen.provider.id === NAKO_PROVIDER_ID) {
            if (desk.name === "main" || desk.pinned) {
              return { error: "Nako passkeys cannot run on the main or pinned desktop; use a task desktop." };
            }
            const entry = passkeyStore?.get(chosen.loginId);
            if (!entry || !passkeyStore) {
              return {
                status: "not_found" as const,
                credential_provider: NAKO_PROVIDER_ID,
                reason: "passkey_not_found",
                url: url ?? "",
                message: `No Nako passkey stored as ${chosen.loginId}.`,
              };
            }
            const acctCheck = verifyNakoAccount(entry, account, url ?? "");
            if (!acctCheck.ok) return acctCheck.result;
            return signInPasskeyFlow({
              cdp,
              store: passkeyStore,
              entry,
              url,
              selector,
              clickText: click_text,
              timeoutMs,
              assertHold,
            });
          }

          const allowAgentPasskeys = desk.name !== "main" && !desk.pinned && (protectedSeat(desk) || !privateHost(manager));
          return runSignInFlow({
            cdp,
            credentialProvider: chosen.provider,
            passkeys: allowAgentPasskeys && passkeyStore ? passkeyStore : undefined,
            itemId: chosen.loginId,
            url,
            account,
            viewer,
            timeoutMs,
            assertHold,
          });
        },
        notice: (res) => ("error" in res ? "Sign-in failed." : signInNotice(res)),
      });
    },
  });

  const registerPasskey = defineTool({
    name: "browser_register_passkey",
    description:
      "Register a new Nako agent passkey on a site's Add Passkey page on a privately held Nako task desktop, save it encrypted in the secrets vault under PASSKEY_*, and clear it from Chrome immediately. Navigate to the site's add-passkey page first (or pass url), then provide selector or click_text for the add-passkey button.",
    parameters: z.strictObject({
      desktop: desktopName.describe("Named Nako task desktop opened with the desktop tool (never main)."),
      url: registerUrl.optional().describe("Optional HTTPS URL to open first. Omit to use the current tab."),
      selector: z.string().trim().min(1).max(300).optional().describe("CSS selector for the Add Passkey / Register button to click."),
      click_text: z.string().trim().min(1).max(120).optional().describe("Visible button text to click if selector is omitted."),
      account: z.string().trim().min(1).max(200).optional().describe("Account email/username to label the saved passkey."),
      name: passkeyName.optional().describe("Optional PASSKEY_* secret name in the vault (auto-generated if omitted)."),
      label: z.string().trim().min(1).max(100).default("nako agent").describe("Human-readable label for the passkey note."),
      timeout_s: z.number().int().min(5).max(120).default(30).describe("Maximum seconds to wait for registration."),
    }),
    execute: async ({ desktop, url, selector, click_text, account, name, label, timeout_s }, call) => {
      assertOwnerCall(call);
      if (!passkeyStore) return { error: "No secrets vault configured" };
      const resolvedDesk = await resolveDesktop(deps, desktop, call);
      if ("error" in resolvedDesk) return resolvedDesk;

      const timeoutMs = timeout_s * 1000;
      return runOnDesktop<PasskeyRegisterResult>({
        manager: resolvedDesk.manager,
        desk: resolvedDesk.desk,
        desktop,
        label: "Registering passkey…",
        requireTaskDesktop: true,
        call,
        timeoutMs,
        run: (cdp, assertHold) =>
          registerPasskeyFlow({
            cdp,
            store: passkeyStore,
            url,
            selector,
            clickText: click_text,
            account,
            name,
            label,
            timeoutMs,
            assertHold,
          }),
        notice: (res) => (res.status === "registered" ? "Passkey saved." : "Passkey registration did not complete."),
      });
    },
  });

  return [listLogins, signIn, registerPasskey];
}
