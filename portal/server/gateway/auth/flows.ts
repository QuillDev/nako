/** Provider-agnostic automated browser sign-in flow (Google, Okta, generic password/TOTP/passkeys). */
import { z } from "zod";
import type { SignInCdp } from "./cdp.ts";
import { assertStoredPasskey } from "./passkeys.ts";
import type { PasskeyEntry, PasskeyStore } from "./passkeys-store.ts";
import { baseDomain, isGooglePropertyHost, type CredentialProvider, type LoginSecret } from "./providers.ts";
import { generateTotp } from "./totp.ts";

export type SignInProvider = "google" | "okta" | "generic";

export type SignInStatus =
  | "signed_in"
  | "already_signed_in"
  | "needs_user_action"
  | "account_mismatch"
  | "origin_mismatch"
  | "failed";

export type SignInResult = {
  status: SignInStatus;
  credential_provider: string;
  provider: SignInProvider;
  account: string | null;
  verified: "account" | "session" | "unverified";
  url: string;
  viewer?: string;
  reason?: string;
  message: string;
  steps: string[];
  timing_ms: {
    vault: number;
    browser: number;
    total: number;
  };
};

const DomStateSchema = z.object({
  url: z.string(),
  origin: z.string(),
  hostname: z.string(),
  pathname: z.string(),
  title: z.string(),
  readyState: z.string(),
  displayedAccount: z.string().nullable(),
  signedInAccount: z.string().nullable(),
  signedInHint: z.boolean(),
  hasYoutubeAvatar: z.boolean(),
  hasSignInLink: z.boolean(),
  hasAccountChooser: z.boolean(),
  chooserHasExpected: z.boolean(),
  hasUseAnotherAccount: z.boolean(),
  identifierSelector: z.string().nullable(),
  passwordSelector: z.string().nullable(),
  totpSelector: z.string().nullable(),
  hasOktaForm: z.boolean(),
  hasGoogleForm: z.boolean(),
  hasPasswordOption: z.boolean(),
  hasTotpOption: z.boolean(),
  hasTryAnotherWay: z.boolean(),
  hasPasskeyOption: z.boolean(),
  hasPasskeyPrompt: z.boolean(),
  hasDevicePrompt: z.boolean(),
  hasCaptcha: z.boolean(),
  hasPostAuthNudge: z.boolean(),
  hasError: z.boolean(),
  errorSummary: z.string().nullable(),
});

type DomState = z.infer<typeof DomStateSchema>;

type ClickKind =
  | "signin"
  | "chooser_account"
  | "another_account"
  | "password_option"
  | "totp_option"
  | "try_another_way"
  | "dismiss_nudge"
  | "submit";

const OKTA_HOST_RE = /\.(?:okta|oktapreview|okta-emea|okta-gov)\.com$/i;
const GOOGLE_AUTH_HOSTS = new Set([
  "accounts.google.com",
  "google.com",
  "www.google.com",
  "gmail.com",
  "mail.google.com",
  "youtube.com",
  "www.youtube.com",
  "drive.google.com",
  "docs.google.com",
  "calendar.google.com",
  "myaccount.google.com",
]);

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export function accountsMatch(actual: string | null | undefined, expected: string | null | undefined): boolean {
  if (!actual || !expected) return false;
  return actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

function uriMatchesOrigin(page: URL, pageHost: string, isLoopback: boolean, rawUri: string): boolean {
  const candidate = URL.parse(rawUri.includes("://") ? rawUri : `https://${rawUri}`);
  if (!candidate) return false;
  const itemHost = candidate.hostname.toLowerCase();
  if (isLoopback) return candidate.protocol === "http:" && candidate.origin === page.origin;
  if (candidate.protocol !== "https:") return false;
  if (OKTA_HOST_RE.test(pageHost) || OKTA_HOST_RE.test(itemHost)) return pageHost === itemHost;
  if (pageHost === "accounts.google.com" && GOOGLE_AUTH_HOSTS.has(itemHost)) return true;
  return pageHost === itemHost || pageHost === `www.${itemHost}` || `www.${pageHost}` === itemHost;
}

/**
 * Strictly verify that the current page's origin is authorized for the selected login item
 * before any password, TOTP, or passkey is used.
 */
export function originAllowedForItem(pageUrl: string, item: Pick<LoginSecret, "uris">): boolean {
  const page = URL.parse(pageUrl);
  if (!page) return false;
  const pageHost = page.hostname.toLowerCase();
  const isLoopback = page.protocol === "http:" && isLoopbackHost(pageHost);
  if (page.protocol !== "https:" && !isLoopback) return false;
  return item.uris.some((raw) => uriMatchesOrigin(page, pageHost, isLoopback, raw));
}

export function detectProvider(state: Pick<DomState, "hostname" | "hasGoogleForm" | "hasOktaForm">): SignInProvider {
  const host = state.hostname.toLowerCase();
  if (OKTA_HOST_RE.test(host) || state.hasOktaForm) return "okta";
  if (host === "accounts.google.com" || isGooglePropertyHost(host) || state.hasGoogleForm) return "google";
  return "generic";
}

function isAuthPath(pathname: string): boolean {
  return /(?:^|\/)(?:login|signin|sign-in|auth|oauth|saml|sso|challenge|servicelogin|accountchooser|identifier|pwd)(?:\/|$)/i.test(pathname);
}

function isOnIdpHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "accounts.google.com" || OKTA_HOST_RE.test(h);
}

function hasPendingAuthUi(state: DomState): boolean {
  return Boolean(
    state.hasError || state.hasCaptcha || state.hasPasskeyOption || state.hasPasskeyPrompt || state.hasDevicePrompt || state.hasPostAuthNudge ||
    state.identifierSelector || state.passwordSelector || state.totpSelector || state.hasAccountChooser ||
    state.hasPasswordOption || state.hasTotpOption || state.hasTryAnotherWay,
  );
}

function hasSignedInSignal(state: DomState): boolean {
  return Boolean(state.signedInAccount || state.signedInHint || state.hasYoutubeAvatar);
}

function reachedExplicitTarget(state: DomState, cur: URL, target: URL): boolean {
  const targetHost = target.hostname.toLowerCase();
  const curHost = cur.hostname.toLowerCase();
  const targetIsIdp = isOnIdpHost(targetHost);
  if (!targetIsIdp && isOnIdpHost(curHost)) return false;
  if (isLoopbackHost(targetHost)) {
    if (cur.origin !== target.origin) return false;
    if (isAuthPath(cur.pathname) && !isAuthPath(target.pathname)) return false;
    return hasSignedInSignal(state) || !isAuthPath(cur.pathname);
  }
  const sameSite = curHost === targetHost || baseDomain(curHost) === baseDomain(targetHost);
  if (!sameSite && !targetIsIdp) return false;
  if (targetHost === "accounts.google.com") return curHost === "myaccount.google.com" || Boolean(state.signedInAccount);
  return hasSignedInSignal(state) || (!isAuthPath(cur.pathname) && !state.hasSignInLink);
}

function targetReached(state: DomState, targetUrl: string | undefined, initialUrl: string): boolean {
  if (hasPendingAuthUi(state)) return false;
  if (state.hasSignInLink && !hasSignedInSignal(state)) return false;
  const cur = URL.parse(state.url);
  if (!cur) return false;
  const target = targetUrl ? URL.parse(targetUrl) : null;
  if (target) return reachedExplicitTarget(state, cur, target);
  const init = URL.parse(initialUrl);
  if (init && isOnIdpHost(init.hostname) && !isOnIdpHost(cur.hostname)) return !state.hasSignInLink;
  if (isAuthPath(cur.pathname)) return false;
  return hasSignedInSignal(state) || Boolean(init && state.url !== initialUrl && !state.hasSignInLink);
}

export function scrubSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.replaceAll(secret, "[REDACTED]");
  }
  return out;
}

const SIGN_IN_PAGE_SCRIPT = `(expected, passkeyUrl) => {
  const visible = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const ariaOf = (el) => (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const textOf = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
  const matchesLabel = (el, re) => re.test(ariaOf(el)) || re.test(textOf(el));
  const firstVisible = (selectors, pred) => {
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (visible(el) && (!pred || pred(el))) return sel;
      }
    }
    return null;
  };
  const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 6000);
  const lower = bodyText.toLowerCase();
  const path = location.pathname.toLowerCase();
  const hasOktaForm = Boolean(document.querySelector('[data-se="o-form"], #okta-sign-in, [data-se="authenticator-button"], input[name="credentials.passcode"]'));
  const hasGoogleForm = Boolean(document.querySelector('#identifierId, #identifierNext, #passwordNext, input[name="Passwd"], input[name="totpPin"], [data-profile-identifier]'));

  const passwordSelector = firstVisible([
    'input[name="Passwd"][type="password"]',
    'input[name="credentials.passcode"][type="password"]',
    'input#okta-signin-password[type="password"]',
    'input[autocomplete="current-password"][type="password"]',
    'input[type="password"]',
  ], (el) => el instanceof HTMLInputElement && el.type === 'password' && !el.readOnly);

  const isTotpContext = /(?:authenticator|verification code|one-time|2-step|two-factor|enter (?:the |a )?code|6-digit|totp)/i.test(bodyText)
    || Boolean(document.querySelector('input#totpPin, input[name="totpPin"], input[autocomplete="one-time-code"]'));
  const totpSelector = passwordSelector ? null : firstVisible(
    isTotpContext
      ? ['input#totpPin', 'input[name="totpPin"]', 'input[autocomplete="one-time-code"]', 'input[name="credentials.passcode"]:not([type="password"])', 'input[name="answer"]', 'input[name="otp"]', 'input[name="code"]', 'input[name="pin"]', 'input[inputmode="numeric"]']
      : ['input#totpPin', 'input[name="totpPin"]', 'input[autocomplete="one-time-code"]'],
    (el) => el instanceof HTMLInputElement && el.type !== 'hidden' && el.type !== 'password' && !el.readOnly,
  );
  const identifierSelector = totpSelector ? null : firstVisible(
    ['input#identifierId', 'input[name="identifier"]', 'input#okta-signin-username', 'input[name="username"]', 'input[name="email"]', 'input[autocomplete="username"]', 'input[type="email"]'],
    (el) => el instanceof HTMLInputElement && el.type !== 'hidden' && el.type !== 'password' && !el.readOnly,
  );

  let displayedAccount = null;
  for (const el of document.querySelectorAll('[data-profile-identifier], #profileIdentifier, [data-se="identifier"], .user-identifier, .identifier, [data-account-email]')) {
    if (!visible(el)) continue;
    const txt = (el.getAttribute('data-profile-identifier') || el.getAttribute('data-account-email') || el.textContent || '').trim();
    const match = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(txt);
    if (match) { displayedAccount = match[0]; break; }
    if (txt && txt.length <= 120 && !/\\s/.test(txt)) { displayedAccount = txt; break; }
  }

  let signedInAccount = null;
  const googleAcctBtn = document.querySelector('a[aria-label*="Google Account:"], a[href*="SignOutOptions"][aria-label], button[aria-label*="Google Account:"]');
  if (googleAcctBtn) {
    const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(googleAcctBtn.getAttribute('aria-label') || '');
    if (m) signedInAccount = m[0];
  }
  if (!signedInAccount) {
    const explicit = document.querySelector('[data-signed-in-account], [data-se="user-menu"], yt-formatted-string#email');
    if (explicit) {
      const raw = explicit.getAttribute('data-signed-in-account') || explicit.getAttribute('aria-label') || explicit.textContent || '';
      const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(raw);
      if (m) signedInAccount = m[0];
      else if (raw.trim() && raw.trim().length <= 120 && explicit.hasAttribute('data-signed-in-account')) signedInAccount = raw.trim();
    }
  }

  const ytLoggedIn = Boolean(window.ytcfg && typeof window.ytcfg.get === 'function' && window.ytcfg.get('LOGGED_IN'));
  const avatarBtn = document.querySelector('button#avatar-btn');
  const hasYoutubeAvatar = Boolean(avatarBtn && visible(avatarBtn));
  const signedInHint = Boolean(
    signedInAccount || ytLoggedIn || hasYoutubeAvatar ||
    document.querySelector('[data-signed-in="true"], [data-se="user-menu"], .okta-dashboard, a[href*="logout" i], button[aria-label*="Account menu" i]')
  );

  const clickables = Array.from(document.querySelectorAll('a, button, [role="button"], [role="link"], [data-identifier]')).filter(visible);
  const hasSignInLink = !identifierSelector && !passwordSelector && !totpSelector && !signedInHint && clickables.some((el) =>
    matchesLabel(el, /^(?:sign in|log in)$/i) || (el instanceof HTMLAnchorElement && /accounts\\.google\\.com\\/ServiceLogin/i.test(el.href))
  );

  const chooserItems = Array.from(document.querySelectorAll('[data-identifier], li[data-authuser]')).filter(visible);
  const hasAccountChooser = !identifierSelector && !passwordSelector && !totpSelector && chooserItems.length > 0;
  const chooserHasExpected = Boolean(expected && chooserItems.some((el) =>
    (el.getAttribute('data-identifier') || '').toLowerCase() === expected || (el.textContent || '').toLowerCase().includes(expected)
  ));
  const hasUseAnotherAccount = hasAccountChooser && clickables.some((el) => matchesLabel(el, /use another account/i));

  const optionMatches = (re) => clickables.some((el) => {
    const container = el.closest('[data-se], .authenticator-row, li');
    const scope = container ? ((container.getAttribute('data-se') || '') + ' ' + (container.textContent || '')).replace(/\\s+/g, ' ').trim() : '';
    return matchesLabel(el, re) || re.test(scope);
  });
  const isPickerPage = !passwordSelector && !totpSelector && (
    Boolean(document.querySelector('[data-se="authenticator-button"], [data-se="okta_password"], [data-se="google_otp"]')) ||
    /(?:choose how you want to sign in|select from the following options|verify it.?s you|2-step verification|select an authenticator)/i.test(bodyText)
  );
  const hasPasswordOption = isPickerPage && optionMatches(/\\b(?:enter your password|password|okta_password)\\b/i);
  const hasTotpOption = isPickerPage && optionMatches(/(?:google authenticator|google_otp|authenticator app|verification code from.*authenticator)/i);
  const hasTryAnotherWay = clickables.some((el) => matchesLabel(el, /^(?:try another way|verify with something else|more ways to verify)$/i));

  const hasCaptcha = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], #captchaimg'))
    || /(?:verify you are human|type the text you hear or see|i.?m not a robot)/i.test(bodyText);
  const pickerHasSavedFactor = isPickerPage && (hasPasswordOption || hasTotpOption);
  const passkeyLabel = /^(?:(?:sign in|log in|continue) with|use) (?:(?:a|your) )?passkey$/i;
  const passkeyOptions = Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"], [role="button"], [role="link"]')).filter((el) => {
    if (!visible(el)) return false;
    const label = ariaOf(el);
    const text = el instanceof HTMLInputElement ? el.value.trim() : textOf(el);
    return passkeyLabel.test(label || text) && (!text || passkeyLabel.test(text));
  });
  const hasPasskeyOption = passkeyOptions.length > 0 && !signedInHint && !hasAccountChooser;
  const hasPasskeyPrompt = !identifierSelector && !passwordSelector && !totpSelector && !pickerHasSavedFactor && (
    hasPasskeyOption || /\\/challenge\\/(?:pk|sk)\\b/.test(path) ||
    /(?:use your passkey|sign in with a passkey|touch your security key|insert your security key|confirm it.?s you with your passkey|windows hello|use a passkey)/i.test(bodyText)
  );
  const hasDevicePrompt = !passwordSelector && !totpSelector && !pickerHasSavedFactor && (
    /\\/challenge\\/dp\\b/.test(path) ||
    /(?:check your phone|tap yes on your phone|google sent a notification|open the (?:gmail|youtube|google) app|push notification sent|waiting for.*push|approve.*on your device)/i.test(bodyText)
  );
  const nudgeKeywords = /(?:add a selfie|simplify your sign-in|faster way to sign in|protect your account|confirm your recovery|add recovery|home address|stay signed in|passkeys.*faster|with passkeys)/i;
  const hasDismissButton = clickables.some((el) => /^(?:not now|skip|no thanks|maybe later|cancel)$/i.test(ariaOf(el)) || /^(?:not now|skip|no thanks|maybe later)$/i.test(textOf(el)));
  const hasPostAuthNudge = !identifierSelector && !passwordSelector && !totpSelector && !hasAccountChooser && hasDismissButton && nudgeKeywords.test(bodyText);

  let errorSummary = null;
  const errEl = document.querySelector('[role="alert"], .okta-form-infobox-error, [data-se="callout"] .error, [aria-live="assertive"], .o-form-has-errors');
  if (errEl && visible(errEl)) {
    const txt = textOf(errEl);
    if (txt && txt.length <= 240 && /(?:wrong|incorrect|invalid|couldn.?t|unable|failed|denied|expired|locked|try again)/i.test(txt)) errorSummary = txt;
  }
  if (!errorSummary && /(?:wrong password|couldn.?t find your google account|invalid passcode|unable to sign in|incorrect code|wrong code)/i.test(lower)) {
    const m = /(?:wrong password[^.]*|couldn.?t find your google account[^.]*|invalid passcode[^.]*|unable to sign in[^.]*|incorrect code[^.]*|wrong code[^.]*)/i.exec(bodyText);
    errorSummary = m ? m[0].slice(0, 200) : 'Authentication error';
  }

  if (passkeyUrl) {
    if (location.href !== passkeyUrl || !hasPasskeyOption || passkeyOptions.length !== 1) return false;
    if (hasCaptcha || hasDevicePrompt || hasPostAuthNudge || errorSummary) return false;
    if (displayedAccount && displayedAccount.toLowerCase() !== expected) return false;
    if (identifierSelector && Array.from(document.querySelectorAll(identifierSelector)).some(el => visible(el) && el.value && el.value.trim().toLowerCase() !== expected)) return false;
    const option = passkeyOptions[0];
    if (option instanceof HTMLAnchorElement && option.hasAttribute('href') && option.origin !== location.origin) return false;
    if (option.form && option.type === 'submit' && new URL(option.getAttribute('formaction') || option.form.action, document.baseURI).origin !== location.origin) return false;
    option.click();
    return true;
  }
  return {
    url: location.href, origin: location.origin, hostname: location.hostname, pathname: location.pathname,
    title: document.title, readyState: document.readyState, displayedAccount, signedInAccount, signedInHint,
    hasYoutubeAvatar, hasSignInLink, hasAccountChooser, chooserHasExpected, hasUseAnotherAccount,
    identifierSelector, passwordSelector, totpSelector, hasOktaForm, hasGoogleForm, hasPasswordOption,
    hasTotpOption, hasTryAnotherWay, hasPasskeyOption, hasPasskeyPrompt, hasDevicePrompt, hasCaptcha, hasPostAuthNudge,
    hasError: Boolean(errorSummary), errorSummary,
  };
}`;

async function inspectPage(cdp: SignInCdp, expectedAccount: string | null): Promise<DomState> {
  const raw = await cdp.evalRaw(`(${SIGN_IN_PAGE_SCRIPT})(${JSON.stringify(expectedAccount?.toLowerCase() ?? "")})`);
  return DomStateSchema.parse(raw);
}

const CLICK_SCRIPT = `(kind, expected) => {
  const visible = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const ariaOf = (el) => (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const textOf = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
  const matchesLabel = (el, re) => re.test(ariaOf(el)) || re.test(textOf(el));
  const click = (el) => { el.scrollIntoView({ block: 'center', inline: 'center' }); el.click(); return true; };

  if (kind === 'chooser_account' && expected) {
    const items = Array.from(document.querySelectorAll('[data-identifier], li[data-authuser]')).filter(visible);
    const hit = items.find((el) => (el.getAttribute('data-identifier') || '').toLowerCase() === expected || (el.textContent || '').toLowerCase().includes(expected));
    return hit ? click(hit) : false;
  }
  const clickables = Array.from(document.querySelectorAll('a, button, input[type="submit"], [role="button"], [role="link"]')).filter(visible);
  if (kind === 'signin') {
    const hit = clickables.find((el) => el instanceof HTMLAnchorElement && /accounts\\.google\\.com\\/ServiceLogin/i.test(el.href))
      || clickables.find((el) => matchesLabel(el, /^(?:sign in|log in)$/i));
    return hit ? click(hit) : false;
  }
  if (kind === 'another_account') {
    const hit = clickables.find((el) => matchesLabel(el, /use another account/i));
    return hit ? click(hit) : false;
  }
  if (kind === 'password_option') {
    for (const sel of ['[data-se="okta_password"] a', '[data-se="okta_password"] button', '[data-se="okta_password"] [role="button"]', '[data-se="okta_password"]']) {
      const okta = document.querySelector(sel);
      if (okta && visible(okta)) return click(okta);
    }
    const hit = clickables.find((el) => {
      const container = el.closest('[data-se], .authenticator-row, li');
      const scope = container ? ((container.getAttribute('data-se') || '') + ' ' + (container.textContent || '')).replace(/\\s+/g, ' ').trim() : (ariaOf(el) + ' ' + textOf(el));
      return /\\b(?:enter your password|password|okta_password)\\b/i.test(scope) && !/passkey|push|okta verify/i.test(scope);
    });
    return hit ? click(hit) : false;
  }
  if (kind === 'totp_option') {
    for (const sel of ['[data-se="google_otp"] a', '[data-se="google_otp"] button', '[data-se="google_otp"] [role="button"]', '[data-se="google_otp"]']) {
      const okta = document.querySelector(sel);
      if (okta && visible(okta)) return click(okta);
    }
    const hit = clickables.find((el) => {
      const container = el.closest('[data-se], .authenticator-row, li');
      const scope = container ? ((container.getAttribute('data-se') || '') + ' ' + (container.textContent || '')).replace(/\\s+/g, ' ').trim() : (ariaOf(el) + ' ' + textOf(el));
      return /(?:google authenticator|google_otp|authenticator app|verification code from.*authenticator)/i.test(scope) && !/okta verify/i.test(scope);
    });
    return hit ? click(hit) : false;
  }
  if (kind === 'try_another_way') {
    const hit = clickables.find((el) => matchesLabel(el, /^(?:try another way|verify with something else|more ways to verify)$/i));
    return hit ? click(hit) : false;
  }
  if (kind === 'dismiss_nudge') {
    const hit = clickables.find((el) => /^(?:not now|skip|no thanks|maybe later|cancel)$/i.test(ariaOf(el)) || /^(?:not now|skip|no thanks|maybe later)$/i.test(textOf(el)));
    return hit ? click(hit) : false;
  }
  if (kind === 'submit') {
    const passkey = (el) => matchesLabel(el, /passkey/i) || /passkey/i.test(el.value || '');
    for (const sel of ['#identifierNext button', '#identifierNext', '#passwordNext button', '#passwordNext', '#totpNext button', '#totpNext', 'input[type="submit"]', 'button[type="submit"]']) {
      const el = Array.from(document.querySelectorAll(sel)).find((el) => visible(el) && !passkey(el));
      if (el) return click(el);
    }
    const hit = clickables.find((el) => !passkey(el) && matchesLabel(el, /^(?:next|sign in|log in|verify|continue|submit)$/i));
    if (hit) return click(hit);
    // Enter can implicitly submit the first button, including a passkey action.
    return Array.from(document.querySelectorAll('button, input[type="submit"]')).some(passkey);
  }
  return false;
}`;

async function clickMatching(cdp: SignInCdp, kind: ClickKind, expectedAccount?: string | null): Promise<boolean> {
  return cdp.evalBool(`(${CLICK_SCRIPT})(${JSON.stringify(kind)}, ${JSON.stringify(expectedAccount?.toLowerCase() ?? "")})`);
}

async function verifyYoutubeAccount(cdp: SignInCdp): Promise<string | null> {
  const opened = await cdp.evalBool(`(() => {
    const btn = document.querySelector('button#avatar-btn');
    if (!(btn instanceof HTMLElement)) return false;
    btn.click();
    return true;
  })()`);
  if (!opened) return null;
  let email: string | null = null;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    email = await cdp.evalString(`(() => {
      const el = document.querySelector('yt-formatted-string#email, #account-header #email');
      const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(el?.textContent?.trim() || '');
      return m ? m[0] : null;
    })()`).catch(() => null);
    if (email) break;
    await Bun.sleep(50);
  }
  await cdp.pressEscape().catch(() => undefined);
  return email;
}

function stateSignature(s: DomState): string {
  return JSON.stringify([
    s.url, s.identifierSelector, s.passwordSelector, s.totpSelector, s.hasAccountChooser,
    s.hasPasswordOption, s.hasTotpOption, s.hasPasskeyOption, s.hasPasskeyPrompt, s.hasDevicePrompt, s.hasCaptcha,
    s.hasPostAuthNudge, s.hasError, s.errorSummary, s.signedInAccount, s.signedInHint, s.hasSignInLink,
  ]);
}

async function waitForStateChange(
  cdp: SignInCdp,
  previous: DomState,
  expectedAccount: string | null,
  deadline: number,
  maxWaitMs = 6000,
): Promise<DomState> {
  const until = Math.min(deadline, Date.now() + maxWaitMs);
  const prevSig = stateSignature(previous);
  while (Date.now() < until) {
    await Bun.sleep(60);
    try {
      const next = await inspectPage(cdp, expectedAccount);
      if (stateSignature(next) !== prevSig && (next.readyState === "interactive" || next.readyState === "complete")) {
        return next;
      }
    } catch {
      // Navigation in flight; execution context is being replaced.
    }
  }
  return inspectPage(cdp, expectedAccount).catch(() => previous);
}

export type RunSignInOptions = {
  cdp: SignInCdp;
  credentialProvider: CredentialProvider;
  passkeys?: PasskeyStore;
  itemId: string;
  url?: string;
  account?: string;
  viewer?: string;
  timeoutMs: number;
  assertHold: () => void;
};

type FlowOutcome = Omit<SignInResult, "credential_provider" | "provider" | "steps" | "timing_ms" | "viewer"> & { provider?: SignInProvider };

type FlowContext = {
  opts: RunSignInOptions;
  secret: LoginSecret;
  expectedAccount: string | null;
  initialUrl: string;
  deadline: number;
  provider: SignInProvider;
  steps: string[];
  sensitiveValues: (string | null | undefined)[];
  identifierOrigins: Set<string>;
  startedPasskey: boolean;
  triedAgentPasskey: boolean;
  triedPassword: boolean;
  triedTotp: boolean;
  triedAnotherWay: boolean;
  clickedSignIn: boolean;
  dismissedNudges: number;
  performedAuthAction: boolean;
};

async function submitForm(cdp: SignInCdp): Promise<void> {
  if (!(await clickMatching(cdp, "submit"))) await cdp.pressEnter();
}

async function handleTargetReached(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | "idle"> {
  let actual = state.signedInAccount;
  if (!actual && state.hasYoutubeAvatar) actual = await verifyYoutubeAccount(flow.opts.cdp);
  if (actual && flow.expectedAccount && !accountsMatch(actual, flow.expectedAccount)) {
    if (!flow.performedAuthAction && flow.provider === "google") {
      const cont = encodeURIComponent(flow.opts.url ?? state.url);
      await flow.opts.cdp.navigate(`https://accounts.google.com/ServiceLogin?continue=${cont}`, Math.max(3000, flow.deadline - Date.now()));
      flow.steps.push("switch_account");
      flow.performedAuthAction = true;
      return "continue";
    }
    return {
      status: "account_mismatch",
      account: actual,
      verified: "account",
      url: state.url,
      reason: "wrong_signed_in_account",
      message: `Signed-in account (${actual}) does not match expected account (${flow.expectedAccount}).`,
    };
  }
  if (flow.startedPasskey && !actual) return "idle";
  const verified = actual ? "account" : state.signedInHint ? "session" : "unverified";
  return {
    status: flow.performedAuthAction ? "signed_in" : "already_signed_in",
    account: actual ?? flow.expectedAccount ?? null,
    verified,
    url: state.url,
    message: flow.performedAuthAction ? `Signed in${actual ? ` as ${actual}` : ""}.` : `Already signed in${actual ? ` as ${actual}` : ""}.`,
  };
}

function hasSavedAlternative(flow: FlowContext): boolean {
  return (Boolean(flow.secret.password) && !flow.triedPassword) || (Boolean(flow.secret.totpSecret) && !flow.triedTotp);
}

function passkeyPending(url: string, providerTitle: string): FlowOutcome {
  return {
    status: "needs_user_action", account: null, verified: "unverified", url, reason: "passkey_pending",
    message: `Selected passkey sign-in, but the account is not verified. Check ${providerTitle} availability and any remaining browser prompt. Do not retry.`,
  };
}

async function runAgentPasskeyAssertion(
  flow: FlowContext,
  state: DomState,
  entry: PasskeyEntry,
): Promise<FlowOutcome | "continue"> {
  const { opts, expectedAccount } = flow;
  const store = opts.passkeys;
  if (!store) return passkeyPending(state.url, opts.credentialProvider.title);
  flow.sensitiveValues.push(entry.record.privateKey);
  const outcome = await assertStoredPasskey({
    cdp: opts.cdp,
    store,
    entry,
    deadline: Math.min(flow.deadline, Date.now() + 10_000),
    assertHold: opts.assertHold,
    trigger: async () => {
      if (!state.hasPasskeyOption) return null;
      opts.assertHold();
      const clicked = await opts.cdp.evalBool(
        `(${SIGN_IN_PAGE_SCRIPT})(${JSON.stringify(expectedAccount?.toLowerCase())}, ${JSON.stringify(state.url)})`,
      );
      return clicked ? null : "Could not confirm a single passkey sign-in option for this account.";
    },
  });
  if (outcome.asserted) {
    flow.performedAuthAction = true;
    flow.steps.push("nako_passkey");
    await waitForStateChange(opts.cdp, state, expectedAccount, flow.deadline);
    return "continue";
  }
  if (outcome.triggerError) {
    return { status: "failed", account: null, verified: "unverified", url: state.url, reason: "passkey_target_changed", message: outcome.triggerError };
  }
  return passkeyPending(state.url, opts.credentialProvider.title);
}

async function tryAgentPasskey(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if ((!state.hasPasskeyOption && !state.hasPasskeyPrompt) || state.hasDevicePrompt || flow.triedAgentPasskey) return null;
  const agentMatches = flow.opts.passkeys?.find(state.hostname, flow.expectedAccount) ?? [];
  const firstMatch = agentMatches[0];
  if (agentMatches.length !== 1 || !firstMatch) return null;
  if (!accountsMatch(flow.secret.username, flow.expectedAccount)) {
    return { status: "account_mismatch", account: null, verified: "unverified", url: state.url, reason: "account_mismatch", message: "Passkey sign-in requires the selected login's username." };
  }
  const verified = await verifySecretTarget(flow, state, "passkey");
  if (!verified.ok) return verified.outcome;
  flow.triedAgentPasskey = true;
  return runAgentPasskeyAssertion(flow, state, firstMatch);
}

function hasDirectlyUsableFactor(secret: LoginSecret, state: DomState): boolean {
  return Boolean(
    (secret.password && (state.passwordSelector || state.hasPasswordOption)) ||
    (secret.totpSecret && (state.totpSelector || state.hasTotpOption)),
  );
}

async function handlePasskey(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.hasPasskeyOption || state.hasDevicePrompt) return null;
  const { secret, expectedAccount, opts } = flow;
  if (!secret.passkeyRpIds.some((rp) => state.hostname === rp || state.hostname.endsWith(`.${rp}`))) return null;
  if (!accountsMatch(secret.username, expectedAccount)) {
    return { status: "account_mismatch", account: null, verified: "unverified", url: state.url, reason: "account_mismatch", message: "Passkey sign-in requires the selected login's username." };
  }
  // Prefer a directly usable saved factor over opening a potentially locked browser extension.
  if (hasDirectlyUsableFactor(secret, state)) return null;
  const verified = await verifySecretTarget(flow, state, "passkey");
  if (!verified.ok) return verified.outcome;
  const hasProviderExtension = Boolean(secret.passkeyExtensionOrigin && await opts.cdp.hasExtension(secret.passkeyExtensionOrigin));
  if (!hasProviderExtension) {
    if (state.identifierSelector && secret.password) return null;
    if (state.hasTryAnotherWay && !flow.triedAnotherWay && hasSavedAlternative(flow)) return null;
    return {
      status: "needs_user_action", account: expectedAccount, verified: "unverified", url: state.url, reason: "passkey_provider_unavailable",
      message: `${opts.credentialProvider.title} extension not detected on this page. Check the extension in this desktop's Chrome profile or save a Nako passkey for this site.`,
    };
  }
  opts.assertHold();
  const clicked = await opts.cdp.evalBool(`(${SIGN_IN_PAGE_SCRIPT})(${JSON.stringify(expectedAccount?.toLowerCase())}, ${JSON.stringify(state.url)})`);
  if (!clicked) return { status: "failed", account: null, verified: "unverified", url: state.url, reason: "passkey_target_changed", message: "Could not confirm a single passkey sign-in option for this account." };
  flow.startedPasskey = true;
  flow.performedAuthAction = true;
  flow.steps.push("select_passkey");
  return "continue";
}

async function handleBlockersAndPrompts(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | "idle" | null> {
  if (state.hasError) {
    return { status: "failed", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "auth_error", message: state.errorSummary ?? "Site rejected the sign-in step." };
  }
  if (state.hasCaptcha) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "captcha", message: "CAPTCHA challenge requires owner completion on the desktop." };
  }
  if (state.hasPostAuthNudge && flow.dismissedNudges < 3 && (await clickMatching(flow.opts.cdp, "dismiss_nudge"))) {
    flow.dismissedNudges++;
    flow.steps.push("dismiss_prompt");
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return "continue";
  }
  if (flow.startedPasskey && !state.hasDevicePrompt) return "idle";
  const agentPasskey = await tryAgentPasskey(flow, state);
  if (agentPasskey) return agentPasskey;
  const passkey = await handlePasskey(flow, state);
  if (passkey) return passkey;
  if (state.hasPasskeyPrompt || state.hasDevicePrompt) {
    const hasAutomated = !flow.startedPasskey && hasSavedAlternative(flow);
    if (hasAutomated && state.hasTryAnotherWay && !flow.triedAnotherWay && (await clickMatching(flow.opts.cdp, "try_another_way"))) {
      flow.triedAnotherWay = true;
      flow.steps.push("try_another_way");
      await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
      return "continue";
    }
    return {
      status: "needs_user_action",
      account: flow.expectedAccount,
      verified: "unverified",
      url: state.url,
      reason: state.hasDevicePrompt ? "device_approval" : "passkey_approval",
      message: state.hasDevicePrompt ? "Device or phone approval is required by the owner." : "No matching saved passkey sign-in option was found on this page.",
    };
  }
  return null;
}

async function handleNavigationChoices(flow: FlowContext, state: DomState): Promise<boolean> {
  if (state.hasPasswordOption && flow.secret.password && !flow.triedPassword && (await clickMatching(flow.opts.cdp, "password_option"))) {
    flow.steps.push("select_password");
    flow.performedAuthAction = true;
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return true;
  }
  if (state.hasTotpOption && flow.secret.totpSecret && !flow.triedTotp && (await clickMatching(flow.opts.cdp, "totp_option"))) {
    flow.steps.push("select_totp");
    flow.performedAuthAction = true;
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return true;
  }
  if (state.hasAccountChooser) {
    if (state.chooserHasExpected && flow.expectedAccount && (await clickMatching(flow.opts.cdp, "chooser_account", flow.expectedAccount))) {
      flow.steps.push("choose_account");
      flow.performedAuthAction = true;
      await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
      return true;
    }
    if (state.hasUseAnotherAccount && (await clickMatching(flow.opts.cdp, "another_account"))) {
      flow.steps.push("use_another_account");
      flow.performedAuthAction = true;
      await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
      return true;
    }
  }
  if (state.hasSignInLink && !flow.clickedSignIn && (await clickMatching(flow.opts.cdp, "signin"))) {
    flow.clickedSignIn = true;
    flow.steps.push("click_sign_in");
    flow.performedAuthAction = true;
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return true;
  }
  return false;
}

async function verifySecretTarget(flow: FlowContext, state: DomState, kind: "password" | "TOTP" | "passkey"): Promise<{ ok: true; liveUrl: string } | { ok: false; outcome: FlowOutcome }> {
  flow.opts.assertHold();
  const liveUrl = await flow.opts.cdp.currentUrl();
  if (!originAllowedForItem(liveUrl, flow.secret) || (kind === "passkey" && liveUrl !== state.url)) {
    return {
      ok: false,
      outcome: {
        status: "origin_mismatch",
        account: flow.expectedAccount,
        verified: "unverified",
        url: liveUrl,
        reason: "origin_mismatch",
        message: `Refused to autofill ${kind} on ${URL.parse(liveUrl)?.origin ?? "unknown origin"}: origin does not match the selected ${flow.opts.credentialProvider.title} login.`,
      },
    };
  }
  if (state.displayedAccount && flow.expectedAccount && !accountsMatch(state.displayedAccount, flow.expectedAccount)) {
    return {
      ok: false,
      outcome: {
        status: "account_mismatch",
        account: state.displayedAccount,
        verified: "unverified",
        url: liveUrl,
        reason: "account_mismatch",
        message: `Refused to autofill ${kind}: page shows ${state.displayedAccount}, expected ${flow.expectedAccount}.`,
      },
    };
  }
  return { ok: true, liveUrl };
}

async function handleIdentifierStep(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.identifierSelector || flow.identifierOrigins.has(state.origin)) return null;
  if (!flow.expectedAccount) {
    return { status: "failed", account: null, verified: "unverified", url: state.url, reason: "missing_username", message: `Selected ${flow.opts.credentialProvider.title} login has no username.` };
  }
  const allowed = originAllowedForItem(state.url, flow.secret) || state.hostname.toLowerCase() === "accounts.google.com";
  if (!allowed) {
    return {
      status: "origin_mismatch",
      account: flow.expectedAccount,
      verified: "unverified",
      url: state.url,
      reason: "origin_mismatch",
      message: `Refused to enter account on ${state.origin}: origin does not match the selected ${flow.opts.credentialProvider.title} login.`,
    };
  }
  if (!(await flow.opts.cdp.fillSelector(state.identifierSelector, flow.expectedAccount))) return null;
  flow.identifierOrigins.add(state.origin);
  flow.performedAuthAction = true;
  flow.steps.push("enter_identifier");
  if (!state.passwordSelector) {
    await submitForm(flow.opts.cdp);
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return "continue";
  }
  return null;
}

async function handlePasswordStep(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.passwordSelector) return null;
  if (flow.triedPassword) {
    return { status: "failed", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "password_not_accepted", message: "Password step did not advance; refusing to retry credentials." };
  }
  if (!flow.secret.password) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "missing_password", message: `Site asked for a password, but the selected ${flow.opts.credentialProvider.title} login has no password saved.` };
  }
  const verified = await verifySecretTarget(flow, state, "password");
  if (!verified.ok) return verified.outcome;
  if (!(await flow.opts.cdp.fillSelector(state.passwordSelector, flow.secret.password, { passwordOnly: true }))) return null;
  flow.triedPassword = true;
  flow.performedAuthAction = true;
  flow.steps.push("enter_password");
  await submitForm(flow.opts.cdp);
  await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
  return "continue";
}

async function resolveTotpCode(provider: CredentialProvider, itemId: string, totpSecret: string): Promise<string | null> {
  if (provider.getTotpCode) return provider.getTotpCode(itemId, totpSecret);
  const local = generateTotp(totpSecret);
  if (!local) return null;
  if (local.remainingMs < 2000 && local.remainingMs > 0) {
    await Bun.sleep(local.remainingMs + 100);
    return generateTotp(totpSecret)?.code ?? null;
  }
  return local.code;
}

async function handleTotpStep(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.totpSelector) return null;
  if (flow.triedTotp) {
    return { status: "failed", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "totp_not_accepted", message: "TOTP code did not advance; refusing to retry." };
  }
  if (!flow.secret.totpSecret) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "missing_totp", message: `Site asked for an authenticator code, but this ${flow.opts.credentialProvider.title} login has no TOTP saved.` };
  }
  const verified = await verifySecretTarget(flow, state, "TOTP");
  if (!verified.ok) return verified.outcome;
  const code = await resolveTotpCode(flow.opts.credentialProvider, flow.opts.itemId, flow.secret.totpSecret);
  if (!code) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: verified.liveUrl, reason: "missing_totp", message: `Could not generate TOTP code from ${flow.opts.credentialProvider.title}.` };
  }
  flow.sensitiveValues.push(code);
  if (!(await flow.opts.cdp.fillSelector(state.totpSelector, code))) return null;
  flow.triedTotp = true;
  flow.performedAuthAction = true;
  flow.steps.push("enter_totp");
  await submitForm(flow.opts.cdp);
  await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
  return "continue";
}

async function stepFlow(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | "idle"> {
  if (flow.startedPasskey && !originAllowedForItem(state.url, flow.secret) && state.origin !== URL.parse(flow.opts.url ?? flow.initialUrl)?.origin) {
    return { status: "origin_mismatch", account: null, verified: "unverified", url: state.url, reason: "origin_mismatch", message: "Unexpected destination after passkey sign-in." };
  }
  if (targetReached(state, flow.opts.url, flow.initialUrl)) return handleTargetReached(flow, state);
  const blocked = await handleBlockersAndPrompts(flow, state);
  if (blocked) return blocked;
  if (await handleNavigationChoices(flow, state)) return "continue";
  const idStep = await handleIdentifierStep(flow, state);
  if (idStep) return idStep;
  const pwStep = await handlePasswordStep(flow, state);
  if (pwStep) return pwStep;
  const totpStep = await handleTotpStep(flow, state);
  if (totpStep) return totpStep;
  return "idle";
}

/**
 * Automated browser sign-in flow: runs credential lookup in parallel with page navigation,
 * verifies exact origin and account before every autofill, handles Google/Okta/generic
 * password, TOTP, Nako agent passkeys, and provider extension passkeys.
 */
export async function runSignInFlow(opts: RunSignInOptions): Promise<SignInResult> {
  const startedAt = performance.now();
  const deadline = Date.now() + opts.timeoutMs;
  const steps: string[] = [];
  let vaultMs = 0;

  const vaultPromise = (async () => {
    const t0 = performance.now();
    const secret = await opts.credentialProvider.getLoginSecret(opts.itemId);
    vaultMs = performance.now() - t0;
    return secret;
  })();

  const browserSetupStart = performance.now();
  const browserReadyPromise = (async () => {
    await opts.cdp.connect(opts.url);
    if (opts.url) {
      const current = await opts.cdp.currentUrl().catch(() => "");
      if (current !== opts.url) await opts.cdp.navigate(opts.url, Math.max(3000, deadline - Date.now()));
      steps.push("navigate");
    }
  })();

  const [secret] = await Promise.all([vaultPromise, browserReadyPromise]);
  const initialUrl = await opts.cdp.currentUrl();
  const flow: FlowContext = {
    opts,
    secret,
    expectedAccount: opts.account?.trim() || secret.username,
    initialUrl,
    deadline,
    provider: "generic",
    steps,
    sensitiveValues: [secret.password, secret.totpSecret],
    identifierOrigins: new Set<string>(),
    startedPasskey: false,
    triedAgentPasskey: false,
    triedPassword: false,
    triedTotp: false,
    triedAnotherWay: false,
    clickedSignIn: false,
    dismissedNudges: 0,
    performedAuthAction: false,
  };

  const finish = (outcome: FlowOutcome): SignInResult => ({
    ...outcome,
    credential_provider: opts.credentialProvider.id,
    provider: outcome.provider ?? flow.provider,
    message: scrubSecrets(outcome.message, flow.sensitiveValues),
    viewer: opts.viewer,
    steps: flow.steps,
    timing_ms: {
      vault: Math.round(vaultMs),
      browser: Math.round(performance.now() - browserSetupStart),
      total: Math.round(performance.now() - startedAt),
    },
  });

  let lastUrl = initialUrl;
  for (let iteration = 0; (flow.startedPasskey || iteration < 20) && Date.now() < deadline; iteration++) {
    opts.assertHold();
    let state: DomState;
    try {
      state = await inspectPage(opts.cdp, flow.expectedAccount);
    } catch {
      await Bun.sleep(100);
      continue;
    }
    lastUrl = state.url;
    const detected = detectProvider(state);
    if (detected !== "generic" || flow.provider === "generic") flow.provider = detected;

    const result = await stepFlow(flow, state);
    if (result === "continue") continue;
    if (result === "idle") {
      await Bun.sleep(150);
      continue;
    }
    return finish(result);
  }

  if (flow.startedPasskey) return finish(passkeyPending(lastUrl, opts.credentialProvider.title));
  return finish({
    status: "needs_user_action",
    account: flow.expectedAccount,
    verified: "unverified",
    url: lastUrl,
    reason: "timeout_or_unrecognized_step",
    message: "Automated sign-in paused before completing. Check the desktop to finish any remaining prompt.",
  });
}
