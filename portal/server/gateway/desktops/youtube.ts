import { cleanupUnconfirmed, Tab, withLogin, type Choose, type Login, type Secret } from "./bitwarden.ts";

export const youtube = "https://www.youtube.com";
const google = "https://accounts.google.com";
export const verified = "Signed in to YouTube. Account verified.";
export const passkeyRequired = "A new passkey sign-in needs you. Stop sharing before signing in manually.";
const unverified = "Couldn’t verify the selected account in YouTube settings.";
const wrong = "A different account is active. I didn’t switch accounts.";
const interrupted = "Private YouTube sign-in stopped.";

// Fixed functions for Chrome's isolated world. Match the signed-in identity on
// the service itself, never a channel name, avatar, redirect or Google cookie.
function service(this: Document, username: string, phase: string) {
  if (this !== document || window !== top || !isSecureContext || location.origin !== "https://www.youtube.com" ||
      !document.hasFocus() || document.visibilityState !== "visible") return "stop";
  if (document.readyState === "loading") return "wait";
  function identity() {
    if (phase !== "verify") return "wait";
    const settings = document.querySelector<HTMLElement>("ytd-settings-app, ytd-page-manager, #page-manager");
    if (!settings?.checkVisibility()) return "wait";
    const signed = settings.innerText.match(/^(?:you[’']re )?signed in as\s+[^\s@]+@[^\s@]+$/img);
    if (signed?.length !== 1) return "wait";
    return signed[0].replace(/^(?:you[’']re )?signed in as\s+/i, "").toLowerCase() === username.toLowerCase() ? "verified" : "wrong";
  }
  if (location.pathname === "/account") return identity();
  if (phase === "finish" && location.pathname !== "/") return "wait";
  const masthead = document.querySelector("ytd-masthead");
  if (masthead?.querySelector("#avatar-btn")?.checkVisibility()) return phase === "finish" ? "done" : "settings";
  function entry(link: HTMLAnchorElement) {
    const url = new URL(link.href);
    if (url.username || url.password || (link.target && link.target !== "_self")) return "stop";
    if (url.origin === "https://accounts.google.com" && url.searchParams.get("service") === "youtube") {
      const next = URL.parse(url.searchParams.get("continue") ?? "");
      if (next?.origin !== location.origin || next.pathname !== "/signin") return "stop";
    } else if (url.origin !== location.origin || url.pathname !== "/signin") return "stop";
    if (phase !== "click") return "signIn";
    link.click();
    return "sent";
  }
  const link = masthead?.querySelector<HTMLAnchorElement>('a[href^="https://accounts.google.com/"], a[href^="/signin"], a[href^="https://www.youtube.com/signin"]');
  return (phase === "start" || phase === "click") && link?.checkVisibility() ? entry(link) : "wait";
}

// Run the preflight and action against the same document. No page text or
// input contents are returned. Never submit another account's password, retry
// a rejected factor, approve a consent request or enroll a new device.
function provider(this: Document, username: string, action?: string, value?: string) {
  const active = () => this === document && window === top && isSecureContext && location.origin === "https://accounts.google.com" &&
    document.hasFocus() && document.visibilityState === "visible";
  const visible = (el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.matches(":disabled") &&
      !el.closest('[inert],[aria-hidden="true"]') && el.contains(this.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  };
  const one = (selector: string) => {
    const matches = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(visible);
    return matches.length === 1 ? matches[0] : undefined;
  };
  function click(button: HTMLElement, step: string) {
    if (action !== step) return step;
    if (!active() || !visible(button)) return "stop";
    button.click();
    return "sent";
  }
  function submit(selector: string, next: string, step: string) {
    const input = one(selector);
    const button = one(next);
    if (!(input instanceof HTMLInputElement) || !button || input.readOnly) return "wait";
    if (input.getAttribute("aria-invalid") === "true") return "rejected";
    if (input.value) return "wait";
    if (!(button instanceof HTMLButtonElement)) return "stop";
    const allowed = () => {
      const form = input.form;
      if (button.form && button.form !== form) return false;
      if (!form) return true;
      const target = button.formTarget || form.target;
      return (!target || target === "_self") && new URL(form.action).origin === location.origin &&
        (!button.hasAttribute("formaction") || new URL(button.formAction).origin === location.origin) &&
        (button.type !== "submit" || (button.formMethod || form.method) === "post");
    };
    if (!allowed()) return "stop";
    if (action !== step || !value) return step;
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (!input.isConnected || input.value !== value || !input.validity.valid || !allowed()) return "stop";
    return click(button, step);
  }
  function chooser() {
    const options = Array.from(document.querySelectorAll<HTMLElement>("[data-identifier]")).filter(visible);
    const matches = options.filter(el => el.dataset.identifier?.toLowerCase() === username.toLowerCase());
    if (matches.length === 1) return click(matches[0], "choose");
    const another = one("#use-other-account");
    if (!matches.length && another) return click(another, "another");
    return options.length ? "wrong" : "wait";
  }
  function challenge() {
    const identity = document.querySelector<HTMLElement>("#displayIdentifier, #profileIdentifier");
    if (!identity?.checkVisibility() || !identity.innerText.trim()) return "wait";
    if (identity.innerText.trim().toLowerCase() !== username.toLowerCase()) return "wrong";
    if (one('[aria-invalid="true"]')) return "rejected";
    if (one('input[type=password][name=Passwd][autocomplete~=current-password]')) {
      return submit('input[type=password][name=Passwd][autocomplete~=current-password]', "#passwordNext button", "password");
    }
    if (one("#totpPin")) return submit("input#totpPin", "#totpNext button", "code");
    const password = one('[data-challengetype="1"]');
    if (password && /^enter your password$/i.test(password.innerText.trim())) return click(password, "usePassword");
    const method = one('[data-challengetype="6"]');
    if (method) return click(method, "authenticator");
    const heading = document.querySelector<HTMLElement>("#headingText, h1")?.innerText ?? "";
    if (/check your (?:phone|device)|google sent a notification|tap yes/i.test(heading) || location.pathname.endsWith("/challenge/dp")) return "phone";
    if (/passkey|security key/i.test(heading)) return "device";
    return "wait";
  }
  if (!active()) return "stop";
  if (document.readyState === "loading") return "wait";
  if (/\/challenge\//i.test(location.pathname)) return challenge();
  if (/\/accountchooser\/?$/i.test(location.pathname)) return chooser();
  if (/\/identifier\/?$/i.test(location.pathname)) return submit("input#identifierId[type=email]", "#identifierNext button", "email");
  return "wait";
}

type Page = NonNullable<Awaited<ReturnType<Tab["focused"]>>>;

async function evaluate(page: Page, fn: typeof service | typeof provider, ...args: string[]) {
  const { result } = await page.tab.call("Runtime.callFunctionOn", {
    objectId: page.objectId, functionDeclaration: fn.toString(), returnByValue: true, silent: true,
    arguments: args.map(value => ({ value })),
  });
  if (typeof result?.value !== "string") throw new Error(interrupted);
  return result.value;
}

async function follow(tab: Tab, login: Login, safe: () => Promise<boolean>, prompt: (message: string) => void) {
  if (!/^[^\s@]+@[^\s@]+$/.test(login.username)) return "Use the Google account email as the saved username.";
  let phase = "start";
  let deadline = Date.now() + 20_000;
  const sent = new Set<string>();
  const world = crypto.randomUUID();
  const next = (step: string, wait = 20_000) => {
    sent.add(step);
    deadline = Date.now() + wait;
  };
  async function onYouTube(page: Page) {
    const step = await evaluate(page, service, login.username, phase).catch(() => "wait");
    if (step === "wait" || sent.has(step)) return;
    if (step === "wrong") return wrong;
    if (step === "done" && phase === "finish") {
      await tab.call("Page.resetNavigationHistory");
      return verified;
    }
    if (!await safe()) return interrupted;
    if (step === "signIn" && phase === "start") {
      if (!login.password) return passkeyRequired;
      if (await evaluate(page, service, login.username, "click") !== "sent") return interrupted;
      phase = "google";
    } else if (step === "settings" || (step === "verified" && phase === "verify")) {
      phase = step === "settings" ? "verify" : "finish";
      await tab.call("Page.navigate", { url: phase === "verify" ? `${youtube}/account` : `${youtube}/` });
    } else return unverified;
    next(step);
  }
  function blocked(step: string) {
    if (step === "wrong") return wrong;
    if (step === "rejected") return "Google didn’t accept the sign-in. I didn’t retry.";
    if (sent.has("device") && (step === "password" || step === "usePassword")) return "Google didn’t complete device sign-in. I didn’t switch to a password.";
    if (["authenticator", "code"].includes(step) && !login.code) return "Google needs an authenticator code that isn’t saved for this login.";
  }
  async function onGoogle(page: Page) {
    if (page.origin !== google || phase !== "google") return "YouTube sign-in left the supported Google flow.";
    const step = await evaluate(page, provider, login.username).catch(() => "wait");
    if (step === "wait" || sent.has(step)) return;
    const reason = blocked(step);
    if (reason) return reason;
    if (step === "phone" || step === "device") {
      prompt(step === "phone" ? "Check your phone for Google’s approval request." : "Google needs your passkey or security key.");
      next(step, 90_000);
      return;
    }
    if (!["choose", "another", "email", "usePassword", "password", "authenticator", "code"].includes(step)) return interrupted;
    const value = step === "password" ? login.password : step === "code" ? await login.code?.() : login.username;
    if (!value || !await safe() || !tab.secure) return interrupted;
    if (await evaluate(page, provider, login.username, step, value) !== "sent") return interrupted;
    next(step);
  }
  while (Date.now() < deadline && await safe()) {
    await Bun.sleep(150);
    // A cross-document navigation can retire the isolated world between reads.
    const page = await tab.focused(world).catch(() => undefined);
    if (!page || !await safe() || !tab.secure) continue;
    const result = page.origin === youtube ? await onYouTube(page) : await onGoogle(page);
    if (result) return result;
  }
  if (phase === "start") return "YouTube didn’t show a supported sign-in link. Check this desktop’s connection.";
  if (phase !== "google") return unverified;
  return sent.has("phone") || sent.has("device") ? "Google device approval didn’t complete." : "Google sign-in didn’t finish. No step was retried.";
}

export async function youtubeSignIn(port: number, secret: Secret, signal: AbortSignal, guard: () => Promise<boolean>,
  choose: Choose, prompt: (message: string) => void, passkeyOnly = false) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  const safe = async () => await guard() && !stop.aborted;
  if (!await safe()) return interrupted;
  let tab: Tab | undefined;
  const close = () => tab?.socket.close();
  let notice = "Couldn’t open a secure YouTube page. Check this desktop’s connection.";
  try {
    tab = await Tab.open(port, youtube, stop);
    stop.addEventListener("abort", close);
    if (stop.aborted) close();
    const current = tab;
    await current.opened;
    const ready = async () => await safe() && current.socket.readyState === WebSocket.OPEN;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && await ready()) {
      const page = await current.focused().catch(() => undefined);
      if (!page) { await Bun.sleep(200); continue; }
      if (page.origin !== youtube || !await ready()) break;
      notice = await withLogin(google, secret, stop, ready, choose, login =>
        follow(current, passkeyOnly ? { username: login.username } : login, ready, prompt));
      break;
    }
  } catch { notice = interrupted; }
  finally {
    stop.removeEventListener("abort", close);
    close();
  }
  if (!tab) return "Couldn’t open YouTube on this desktop.";
  if (notice === verified && await safe()) return verified;
  // Never show an unfinished challenge, account settings or a filled field.
  if (!await tab.discard(port).catch(() => false)) return cleanupUnconfirmed;
  return stop.aborted || notice === verified ? interrupted : notice;
}
