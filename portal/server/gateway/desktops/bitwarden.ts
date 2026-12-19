import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const usernameRequired = "choose a username.";
export const cleanupUnconfirmed = "cleanup unconfirmed. keep sharing off.";
export const signInSubmitted = "sign-in submitted. check the site for any further steps.";
const stopped = "sign-in stopped. check the page and account.";
const noPage = "open one focused https sign-in page.";

export type Secret = (name: "BW_CLIENTID" | "BW_PASSWORD") => string | null;

const jsonText = z.string().transform((text, ctx): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    ctx.addIssue({ code: "custom", message: "invalid json" });
    return z.NEVER;
  }
});
const Status = jsonText.pipe(z.object({ status: z.literal("locked"), userId: z.string().min(1) }));
const Items = jsonText.pipe(z.object({
  id: z.string().optional(), type: z.number(), name: z.string().optional(), reprompt: z.number().nullish(), deletedDate: z.string().nullish(),
  login: z.object({
    username: z.string().nullish(), password: z.string().nullish(), totp: z.string().nullish(),
    fido2Credentials: z.object({ rpId: z.string().nullish() }).array().nullish(),
    uris: z.object({ uri: z.string(), match: z.number().nullish() }).array().nullish(),
  }).nullish(),
}).array());

function site(uri: string) {
  if (!/^https:\/\/[^/@?#\\\s]+(?:[/?#]|$)/i.test(uri)) return;
  const url = URL.parse(uri);
  if (!url || url.protocol !== "https:" || url.username || url.password || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]+$/.test(url.hostname)) return;
  if (url.hostname.length > 253 || url.hostname.split(".").some(part => part.length > 63 || part.startsWith("-") || part.endsWith("-"))) return;
  if (url.hostname.endsWith(".localhost") || url.hostname.endsWith(".local")) return;
  return url.origin;
}

function select(items: z.infer<typeof Items>, origin: string, username?: string) {
  const matches = items.filter(item => item.type === 1 && !item.deletedDate && item.login?.uris?.some(
    // Never widen Bitwarden's path-specific, regex or "never" rules to a whole site.
    ({ uri, match }) => (match == null || match === 0 || match === 1) && site(uri) === origin,
  ) && (username === undefined || item.login.username === username));
  // Keep passkey-only Google accounts in the chooser without treating a key as a password.
  const googleKey = (login: z.infer<typeof Items>[number]["login"]) => origin === "https://accounts.google.com" &&
    !!login?.fido2Credentials?.some(key => key.rpId === "google.com" || key.rpId === "accounts.google.com");
  if (matches.length && username === undefined) {
    const options = matches.flatMap(({ login, reprompt, name }) => {
      const user = login?.username;
      if (reprompt || !user || user.length > 320 || /[\p{Cc}\p{Cf}]/u.test(user)) return [];
      if (login.password ? user.includes(login.password) || name?.includes(login.password) : !googleKey(login)) return [];
      return [{ username: user, name: name?.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 80) ?? "" }];
    });
    if (options.length !== matches.length || new Set(options.map(o => o.username)).size !== options.length) return;
    if (matches.length > 1) return options;
  }
  const [item] = matches;
  if (matches.length !== 1 || item.reprompt || !item.login) return;
  const login = item.login;
  if (!login.username || (!login.password && !googleKey(login))) return;
  return { username: login.username, password: login.password || undefined, name: item.name ?? "",
    authenticator: login.totp && item.id && z.uuid().safeParse(item.id).success ? item.id : undefined };
}

// Only the previously authenticated, dedicated CLI installation. Never resolve a
// command from the workspace or inherit the gateway's environment, stdin or logs.
async function vault(origin: string, secret: Secret, signal: AbortSignal, username?: string, authenticator?: string) {
  const home = homedir();
  const cli = join(home, ".local/share/bw-cli/node_modules/@bitwarden/cli/build/bw.js");
  const data = join(home, ".config/nako-bitwarden");
  if (realpathSync(join(home, ".local/bin/bw")) !== cli || realpathSync(data) !== data) return;
  async function bw(args: string[], extra: Record<string, string> = {}, stop = signal) {
    stop.throwIfAborted();
    const child = Bun.spawn([cli, ...args], {
      cwd: data, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal: stop, killSignal: "SIGKILL",
      env: { HOME: home, PATH: "/usr/bin:/bin", BITWARDENCLI_APPDATA_DIR: data, BW_NOINTERACTION: "true", ...extra },
    });
    const [code, text] = await Promise.all([child.exited, Bun.readableStreamToText(child.stdout)]);
    if (code !== 0 || stop.aborted) throw new Error(stopped);
    return text.trim();
  }
  const status = Status.parse(await bw(["status"]));
  if (`user.${status.userId}` !== secret("BW_CLIENTID")) return;
  const password = secret("BW_PASSWORD");
  if (!password) return;
  try {
    const session = await bw(["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { BW_PASSWORD: password });
    if (!session) return;
    const env = { BW_SESSION: session };
    await bw(["sync", "--quiet"], env);
    const items = await bw(["list", "items", "--search", new URL(origin).hostname], env);
    const login = select(Items.parse(items), origin, username);
    if (!authenticator) return login;
    if (!login || Array.isArray(login) || login.authenticator !== authenticator) return;
    const code = await bw(["get", "totp", authenticator], env);
    if (/^\d{6}$/.test(code)) return { ...login, code };
  } finally {
    await bw(["lock"], {}, AbortSignal.timeout(8_000));
  }
}

const Target = z.object({ type: z.string(), id: z.string(), subtype: z.string().optional() });
const Targets = Target.array();
const Frame = z.object({
  id: z.string(), loaderId: z.string(), url: z.string(), securityOrigin: z.string(), secureContextType: z.string(),
});
const Reply = z.object({
  frameTree: z.object({ frame: Frame }).optional(), executionContextId: z.int().optional(),
  result: z.object({ objectId: z.string().optional(), value: z.union([z.boolean(), z.string()]).optional() }).optional(),
  exceptionDetails: z.never().optional(),
});
const Message = jsonText.pipe(z.object({
  id: z.int().optional(), method: z.string().optional(), params: z.unknown().optional(), result: Reply.optional(),
}));
const Secure = z.object({ visibleSecurityState: z.object({
  securityState: z.literal("secure"), certificateSecurityState: z.object({ certificateNetworkError: z.never().optional() }),
}) });

// One command at a time. Keep the original socket and isolated document handle
// through the handoff, never resolving the target again by URL or context number.
export class Tab {
  readonly socket: WebSocket;
  readonly opened: Promise<void>;
  secure = false;
  #id = 0;
  #pending?: { resolve: (reply: z.infer<typeof Reply>) => void; reject: () => void };

  static async open(port: number, origin: string, signal: AbortSignal) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(noPage);
    const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(origin)}`, {
      method: "PUT", proxy: false, redirect: "error", signal,
    });
    if (!response.ok) throw new Error(noPage);
    const page = Target.parse(await response.json());
    if (page.type !== "page" || page.subtype || !/^[a-f0-9]{32}$/i.test(page.id)) throw new Error(noPage);
    return new Tab(port, page.id);
  }

  async discard(port: number) {
    const options = { proxy: false, redirect: "error", signal: AbortSignal.timeout(3000) } as const;
    const endpoint = `http://127.0.0.1:${port}/json`;
    await fetch(`${endpoint}/close/${this.id}`, options);
    while (!options.signal.aborted) {
      const response = await fetch(`${endpoint}/list`, options);
      if (response.ok && !Targets.parse(await response.json()).some(t => t.id === this.id)) return true;
      await Bun.sleep(100);
    }
    return false;
  }

  constructor(port: number, readonly id: string) {
    const socket = this.socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${id}`);
    this.opened = new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      const fail = () => {
        reject(new Error(noPage));
        this.#pending?.reject();
      };
      socket.addEventListener("close", fail);
      socket.addEventListener("error", fail);
    });
    socket.addEventListener("message", ({ data }) => {
      try {
        const message = Message.parse(data);
        if (message.method === "Security.visibleSecurityStateChanged") {
          this.secure = Secure.safeParse(message.params).success;
        }
        if (message.id !== this.#id) return;
        if (!message.result) this.#pending?.reject();
        else this.#pending?.resolve(message.result);
      } catch {
        socket.close();
      }
    });
  }

  call(method: string, params: object = {}) {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error(noPage);
    return new Promise<z.infer<typeof Reply>>((resolve, reject) => {
      this.#pending = { resolve, reject: () => reject(new Error(noPage)) };
      this.socket.send(JSON.stringify({ id: ++this.#id, method, params }));
    }).finally(() => { this.#pending = undefined; });
  }

  async focused(worldName?: string) {
    await this.opened;
    const frame = (await this.call("Page.getFrameTree")).frameTree?.frame;
    if (!frame || frame.id !== this.id || !frame.loaderId) throw new Error(noPage);
    const { executionContextId } = await this.call("Page.createIsolatedWorld", { frameId: frame.id, worldName });
    if (!executionContextId) throw new Error(noPage);
    const { result } = await this.call("Runtime.evaluate", {
      contextId: executionContextId, silent: true,
      expression: `window === top && document.visibilityState === 'visible' && document.hasFocus() && document`,
    });
    if (result?.value === false) return;
    const origin = site(frame.url);
    if (!result?.objectId || !origin || frame.securityOrigin !== origin || frame.secureContextType !== "Secure") throw new Error(noPage);
    await this.call("Security.enable");
    if (!this.secure) throw new Error(noPage);
    return { tab: this, origin, loaderId: frame.loaderId, objectId: result.objectId };
  }
}

type Page = NonNullable<Awaited<ReturnType<Tab["focused"]>>>;
const pending = new Map<number, Page>();

export function cancelLoginSite(port: number) {
  pending.get(port)?.tab.socket.close();
  pending.delete(port);
}

export async function loginSite(port: number): Promise<string> {
  cancelLoginSite(port);
  const tabs: Tab[] = [];
  const deadline = AbortSignal.timeout(5_000);
  const close = () => tabs.forEach(tab => tab.socket.close());
  deadline.addEventListener("abort", close);
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(noPage);
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: "error", proxy: false, signal: deadline });
    if (!response.ok) throw new Error(noPage);
    const targets = Targets.parse(await response.json());
    const pages = targets.filter(t => t.type === "page" && !t.subtype);
    if (pages.length > 40 || pages.some(t => !/^[a-f0-9]{32}$/i.test(t.id))) throw new Error(noPage);
    for (const page of pages) tabs.push(new Tab(port, page.id));
    const focused = (await Promise.all(tabs.map(tab => tab.focused()))).filter(p => p !== undefined);
    if (focused.length !== 1 || deadline.aborted) throw new Error(noPage);
    const [page] = focused;
    pending.set(port, page);
    setTimeout(() => { if (pending.get(port) === page) cancelLoginSite(port); }, 120_000).unref();
    return page.origin;
  } catch {
    throw new Error(noPage);
  } finally {
    deadline.removeEventListener("abort", close);
    for (const tab of tabs) if (pending.get(port)?.tab !== tab) tab.socket.close();
  }
}

// Runs synchronously in Chrome's isolated world. The focused site
// owns its submit handlers and redirects. Only fixed code crosses as JS source.
function submit(this: Document, origin: string, username?: string, password?: string) {
  const active = () => document === this && window === top && isSecureContext && window.origin === origin &&
    location.origin === origin && document.visibilityState === "visible" && document.hasFocus();
  const visible = (field: HTMLElement) => {
    const box = field.getBoundingClientRect();
    return field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      !field.closest("[inert],[aria-hidden=true]") && !field.matches(":disabled") &&
      this.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === field;
  };
  function standardForm() {
    if (!active() || document.querySelector("base[target], [autocomplete~=one-time-code i], [autocomplete~=new-password i]")) return;
    const fields = document.querySelectorAll<HTMLInputElement>('input[type="password" i]');
    const pass = fields[0];
    const form = pass?.form;
    if (fields.length !== 1 || !form || pass.autocomplete !== "current-password" || pass.value || pass.readOnly) return;
    const action = new URL(form.action);
    if (form.method !== "post" || (form.target && form.target !== "_self") || action.protocol !== "https:" ||
        action.origin !== origin || action.username || action.password || form.noValidate || !visible(pass)) return;
    return { form, pass };
  }
  function inputs(form: HTMLFormElement, pass: HTMLInputElement) {
    const controls = Array.from(form.elements);
    const [user, other] = controls.filter(c => !c.matches('input:is([type=hidden i],[type=checkbox i],[type=submit i]),button') && c !== pass);
    if (other || !(user instanceof HTMLInputElement) || !["text", "email"].includes(user.type) ||
        !["username", "email"].includes(user.autocomplete) || user.readOnly || user.value || !visible(user)) return;
    const buttons = controls.filter(c => (c instanceof HTMLButtonElement || c instanceof HTMLInputElement) && c.type === "submit");
    const button = buttons[0];
    if (buttons.length !== 1 || !(button instanceof HTMLElement) || !visible(button) ||
        button.matches("[formaction],[formmethod],[formtarget],[formnovalidate],[formenctype]")) return;
    for (const field of [user, pass]) {
      if (!field.name || controls.some(c => c !== field && c.getAttribute("name") === field.name)) return;
    }
    return { user, button, controls };
  }
  const candidate = standardForm();
  if (!candidate) return false;
  const { form, pass } = candidate;
  const found = inputs(form, pass);
  if (!found) return false;
  if (username === undefined || password === undefined) return username === undefined && password === undefined;
  const { user, button, controls } = found;
  const clear = () => {
    user.value = "";
    pass.value = "";
    if (user.value || pass.value) throw new Error();
  };
  try {
    user.value = username;
    pass.value = password;
    if (user.value !== username || pass.value !== password || controls.some(c => c.matches(":invalid")) || !active()) return false;
    HTMLFormElement.prototype.requestSubmit.call(form, button);
    return true;
  } finally {
    clear();
  }
}

export type Choose = (options: { username: string; name: string }[], signal: AbortSignal) => Promise<string | undefined>;

async function resolveLogin(origin: string, secret: Secret, stop: AbortSignal, username: string | undefined,
  choose: Choose | undefined, safe: () => Promise<boolean>) {
  const login = await vault(origin, secret, stop, username);
  if (!Array.isArray(login)) {
    if (!login || !choose) return login;
    return await choose([{ username: login.username, name: login.name }], stop) === login.username ? login : undefined;
  }
  // The CLI is locked again. Keep only identifiers while the owner decides.
  const selected = await choose?.(login, stop);
  if (!selected) return usernameRequired;
  if (stop.aborted || !login.some(o => o.username === selected) || !await safe()) return;
  const fresh = await vault(origin, secret, stop, selected);
  return Array.isArray(fresh) ? undefined : fresh;
}

// Check the same form before opening the vault and again at submission.
async function supported({ tab, objectId, origin }: Page) {
  const { result } = await tab.call("Runtime.callFunctionOn", {
    objectId, functionDeclaration: submit.toString(), returnByValue: true, silent: true,
    arguments: [{ value: origin }],
  });
  return result?.value === true;
}

let busy = false;

export type Login = { username: string; password?: string; code?: () => Promise<string | undefined> };

// Use the same exclusive CLI and choice validation for multi-page sign-ins.
export async function withLogin(origin: string, secret: Secret, stop: AbortSignal, safe: () => Promise<boolean>,
  choose: Choose, run: (login: Login) => Promise<string>) {
  if (busy || stop.aborted) return stopped;
  busy = true;
  try {
    const login = await resolveLogin(origin, secret, stop, undefined, choose, safe).catch(() => null);
    if (login === null) return "Couldn’t access the desktop’s Bitwarden vault.";
    if (!login) return "No matching saved Google login. Check the account label and accounts.google.com in Bitwarden.";
    if (login === usernameRequired) return usernameRequired;
    const code = login.authenticator ? async () => {
      if (stop.aborted || !await safe()) return;
      const fresh = await vault(origin, secret, stop, login.username, login.authenticator);
      if (fresh && "code" in fresh) return fresh.code;
    } : undefined;
    return await run({ username: login.username, password: login.password, code });
  } finally { busy = false; }
}

export async function bitwardenSignIn(port: number, origin: string, secret: Secret, signal: AbortSignal,
  username: string | undefined, privateNow: () => boolean | Promise<boolean>, choose?: Choose): Promise<string> {
  const page = pending.get(port);
  pending.delete(port);
  if (!page) return stopped;
  const { tab, objectId } = page;
  if (busy || origin !== page.origin || signal.aborted) {
    tab.socket.close();
    return stopped;
  }
  busy = true;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const close = () => tab.socket.close();
  stop.addEventListener("abort", close);
  let sent = false;
  try {
    const unchanged = async () => {
      const frame = (await tab.call("Page.getFrameTree")).frameTree?.frame;
      return tab.secure && frame?.id === tab.id && frame.loaderId === page.loaderId &&
        frame.securityOrigin === origin && site(frame.url) === origin;
    };
    const safe = async () => await unchanged() && await privateNow() === true &&
      !stop.aborted && tab.secure && tab.socket.readyState === WebSocket.OPEN;
    if (!await safe()) return stopped;
    if (!await supported(page)) {
      if (origin === "https://accounts.google.com") return "For YouTube, say ‘sign in to YouTube’. Other Google sign-ins aren’t supported here.";
      return "Stop sharing to sign in manually. Private sign-in needs both fields on one page.";
    }
    if (!await safe()) return stopped;
    const login = await resolveLogin(origin, secret, stop, username, choose, safe);
    if (stop.aborted || !login) return stopped;
    if (login === usernameRequired) return usernameRequired;
    if (!login.password || !await safe()) return stopped;
    sent = true;
    const { result } = await tab.call("Runtime.callFunctionOn", {
      objectId, functionDeclaration: submit.toString(), returnByValue: true, silent: true,
      arguments: [origin, login.username, login.password].map(value => ({ value })),
    });
    if (result?.value === true) return signInSubmitted;
    return result?.value === false ? stopped : cleanupUnconfirmed;
  } catch {
    return sent ? cleanupUnconfirmed : stopped;
  } finally {
    busy = false;
    stop.removeEventListener("abort", close);
    close();
  }
}
