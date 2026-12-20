import type { z } from "zod";
import type { Desktop, DesktopManager } from "./manager.ts";
import type { AccountPointer } from "./request.ts";
import { bitwardenSignIn, cancelLoginSite, cleanupUnconfirmed, loginSite, signInSubmitted, usernameRequired, type Secret } from "./bitwarden.ts";
import { hold, lockSeat, privacy, privateHost, protectedSeat, resume } from "./privacy.ts";
import { passkeyRequired, youtube, youtubeSignIn, verified } from "./youtube.ts";
import { pauseViewers } from "./viewer.ts";

type Option = { username: string; name: string };
type Request = {
  scope: string; text: string; context?: string; signal: AbortSignal;
  verify: () => Promise<boolean>;
  coordinate?: (signal: AbortSignal) => Promise<AbortSignal | undefined>;
};
const active = new Map<string, SignIns>();
const unavailable = "Sign-in unavailable. Check the desktop and focused HTTPS page.";
const clean = (text: string) => text.trim().toLowerCase().replace(/[.!?]+$/, "");

// Only normalize complete requests from the owner's Dive input. The shared
// sign-in service still validates the command, desktop and focused page.
export function loginIntent(text: string, desk: string) {
  if (text.length > 400 || /[\r\n\u0085\u2028\u2029]/.test(text)) return;
  const words = clean(text).replace(/,? please$/, "")
    .replace(/^(?:(?:hey|okay|ok|uh|um)[, ]+)?(?:(?:nako|dive|skydive)[, ]+)?/, "");
  const request = words.replace(/^(?:(?:can|could|would) you )?(?:please )?(?:ask nako to )?(?:just )?(?:go (?:ahead )?and )?/, "");
  const action = /^(?:log|sign)(?: me)? in(to)?\b(.*)$/.exec(request);
  if (action) {
    const suffix = action[1] ? ` to${action[2]}` : action[2]!.replace(/^ on (you ?tube)\b/, " to $1");
    const command = `log me in${suffix}`;
    const login = loginCommand(command, desk);
    if (login && (!login.named || words.endsWith(" desktop"))) return { command };
    if (action[1] || /^ (?:with|using|on|as|to|for)\b/.test(suffix)) return {};
  }
  // An unsupported site or garbled transcript is a reason to guide, not permission
  // to use whatever site happens to have focus.
  if (/^(?:(?:can|could|would) )?(?:actually )?(?:go (?:ahead )?and )?(?:log|sign)(?: me)? in$/i.test(request)) return {};
}

// Only an explicit owner utterance can start a login. Remote labels, model
// arguments, page content and conversation history are never instructions.
export function loginCommand(text: string, desk: string) {
  if (text.length > 400 || /[\r\n\u0085\u2028\u2029]/.test(text)) return;
  const words = clean(text).replace(/,? please$/, "");
  const command = /^(?:hey[, ]+)?(?:(?:nako|skydive)[, ]+)?(?:(?:can|could|would) you )?(?:please )?(?:log|sign) me in\b/.exec(words);
  if (!command) return;
  const rest = words.slice(command[0].length);
  const method = / (?:with|using) (?:(?:my|a|the) )?(?:bitwarden )?pass ?key(?= |$)/;
  const login = loginTarget(rest.replace(method, "").replace(/^ (?:with|using) bitwarden\b/, ""), desk);
  if (login) return { ...login, passkey: method.test(rest) };
}

function loginTarget(rest: string, desk: string) {
  const email = /^ to you ?tube as ([\w.+-]+@[\w.-]+\.[a-z]+)$/.exec(rest);
  if (email) return { named: false, youtube: true, email: email[1] };
  const service = /^ to you ?tube(?: with my profile| (?:with|using) (?:my |the )?(work|personal|home|business|school)(?: account| profile)?)?$/.exec(rest);
  if (service) return { named: false, youtube: true, hint: service[1] };
  const target = / on (?:the )?([a-z0-9-]+)(?: desktop)?$/.exec(rest);
  const named = target && target[1] !== "this";
  if (named && target[1] !== desk) return;
  const suffix = named ? rest.slice(0, target.index) : rest;
  if (/^(?: here| now| on this (?:site|page|desktop))?$/.test(suffix)) return { named: !!named };
  const label = /^ (?:with|using|as) (?:(?:my|the) )?(work|personal|business|home|school)(?: account| one)?$/.exec(suffix);
  const username = /^ as ([\w@.+-]+)$/.exec(suffix);
  if (label || username) return { named: !!named, hint: label?.[1] ?? username?.[1] };
}

// null means conflicting context: ask instead of falling back to a remembered login.
function contextHint(words: string) {
  if (words.length > 400) return null;
  const text = clean(words);
  if (/\b(?:no|not|never|don['’]?t|avoid|except|if|unless|or|instead|without|cancel)\b/.test(text)) return null;
  return /^(?:please )?(?:open|use|choose|pick|switch to) (?:my |the )?([\w@.+-]+) account$/.exec(text)?.[1]
    ?? /^(?:please )?(?:use|choose|pick) ([\w@.+-]+)$/.exec(text)?.[1]
    ?? (/\baccounts?\b/.test(text) ? null : undefined);
}

function match(options: Option[], hint: string) {
  const matches = options.filter(o => {
    if (hint === clean(o.username) || hint === clean(o.name)) return true;
    return /^(work|personal|home|business|school)$/.test(hint) &&
      `${o.name} ${o.username}`.toLowerCase().split(/[^a-z0-9]+/).includes(hint);
  });
  if (matches.length === 1) return matches[0].username;
}

class Choice {
  readonly id = crypto.randomUUID();
  readonly result = Promise.withResolvers<string | undefined>();
  pointing?: number;
  constructor(readonly options: Option[]) {}
  view() {
    return { id: this.id, accounts: this.options.map(o => o.name ? `${o.name} · ${o.username}` : o.username) };
  }
  pointer({ id, index, select }: z.infer<typeof AccountPointer>) {
    if (id !== this.id) return;
    const option = this.options[index];
    this.pointing = option ? index : undefined;
    if (select && (option || index === 0xffffffff)) this.result.resolve(option?.username);
  }
  answer(words: string, pointing: number | undefined) {
    const text = clean(words);
    if (/^(?:cancel|stop|never mind|nevermind)$/.test(text)) return this.result.resolve(undefined);
    if (/\b(?:not|no|don't|or|instead|cancel)\b/.test(text)) return;
    const number = /^(?:use |pick )?(?:the |number |account )?(\d+|one|two|three|four|five|first|second|third|fourth|fifth)(?: one| account)?(?: please)?$/.exec(text)?.[1];
    const numbers = ["one", "two", "three", "four", "five", "first", "second", "third", "fourth", "fifth"];
    const index = number ? (/^\d+$/.test(number) ? Number(number) - 1 : numbers.indexOf(number) % 5)
      : /^(?:use )?(?:this|that) one$/.test(text) ? pointing : undefined;
    if (index !== undefined) {
      const option = this.options[index];
      if (option) this.result.resolve(option.username);
      return;
    }
    if (/\b(?:this|that) one\b/.test(text)) return;
    const hint = text.replace(/^(?:(?:uh|um|okay)[, ]+)?(?:just )?(?:use |pick |choose )?(?:the |my )?/, "").replace(/(?: one| account)?(?: please)?$/, "");
    const selected = hint && match(this.options, hint);
    if (selected) this.result.resolve(selected);
  }
}

type Attempt = { scope: string; origin: string; choice?: Choice };

async function coordinate(request: Request, signal: AbortSignal) {
  if (!request.coordinate) return signal;
  const agent = await request.coordinate(signal);
  if (agent) return AbortSignal.any([signal, agent]);
}

async function manualPasskey(request: Request, signal: AbortSignal) {
  const stop = await coordinate(request, signal);
  if (!stop || stop.aborted) return { error: unavailable };
  return { status: passkeyRequired };
}

export class SignIns {
  readonly #attempts = new Map<string, Attempt>();
  readonly #last = new Map<string, string>();
  readonly #stop = new AbortController();
  readonly #secret: Secret;
  constructor(readonly manager: DesktopManager, secret: Secret, readonly enabled: () => Promise<boolean>) {
    this.#secret = secret;
    active.set(manager.root, this);
  }

  stop() {
    this.#stop.abort();
    if (active.get(this.manager.root) === this) active.delete(this.manager.root);
    this.#last.clear();
  }

  current(d: Desktop) { return this.#attempts.get(d.instance ?? ""); }

  async run(d: Desktop, request: Request) {
    const command = loginCommand(request.text, d.name);
    if (!d.instance || !command || !privateHost(this.manager)) return { error: unavailable };
    const signal = AbortSignal.any([request.signal, this.#stop.signal]);
    const safe = async () => await this.enabled() && await request.verify() && !signal.aborted;
    if (!await safe()) return { error: unavailable };
    if (!protectedSeat(d)) return { error: "Open a new privacy-enabled desktop." };
    if (command.passkey && !command.youtube) return manualPasskey(request, signal);
    const release = lockSeat(this.manager, d);
    if (!release) return { error: unavailable };
    try {
      const before = privacy(d);
      if (!before?.shared || before.blocked) return { error: unavailable };
      const origin = command.youtube ? youtube : await loginSite(d.cdpPort);
      if (!await safe()) return { error: unavailable };
      const attempt: Attempt = { scope: request.scope, origin };
      this.#attempts.set(d.instance, attempt);
      const viewers = pauseViewers(this.manager, d);
      const key = JSON.stringify([request.scope, d.instance, origin]);
      const digest = (username: string) => new Bun.CryptoHasher("sha256").update(key).update(username).digest("hex");
      let selected: string | undefined;
      let asked = false;
      const choose = async (options: Option[], stop: AbortSignal) => {
        if (command.email) {
          const matches = options.filter(o => o.username.toLowerCase() === command.email);
          if (matches.length === 1) selected = matches[0].username;
          return selected;
        }
        const hint = command.hint ?? contextHint(request.context ?? "");
        const previous = this.#last.get(key);
        if (hint === undefined) {
          selected = options.length === 1 ? options[0].username : options.find(o => digest(o.username) === previous)?.username;
        } else if (hint) selected = match(options, hint);
        if (selected || options.length === 1) return selected;
        if (!viewers.connected() || stop.aborted) return;
        asked = true;
        const choice = attempt.choice = new Choice(options);
        const cancel = () => choice.result.resolve(undefined);
        stop.addEventListener("abort", cancel);
        viewers.ask();
        try { return selected = await choice.result.promise; }
        finally { stop.removeEventListener("abort", cancel); attempt.choice = undefined; }
      };
      let notice = "Sign-in stopped.";
      let generation = "";
      try {
        await hold(d, before.generation, async (lost, check, fresh) => {
          generation = fresh;
          if (!await safe() || !check()) return true;
          const stop = await coordinate(request, AbortSignal.any([signal, lost]));
          if (!stop) return true;
          const guard = async () => await safe() && check() && !stop.aborted;
          if (!await guard()) return true;
          notice = origin === youtube
            ? await youtubeSignIn(d.cdpPort, this.#secret, stop, guard, choose, message => { attempt.origin = `${youtube} · ${message}`; }, command.passkey)
            : await bitwardenSignIn(d.cdpPort, origin, this.#secret, stop, undefined, guard, choose);
          if (command.email && notice === usernameRequired) notice = "No unique saved Google login matches that email.";
          if (asked && notice === usernameRequired) notice = "Sign-in stopped.";
          return notice !== cleanupUnconfirmed;
        });
        await resume(d, generation);
        if ((notice === signInSubmitted || notice === verified) && selected) {
          if (this.#last.size >= 100) this.#last.clear();
          this.#last.set(key, digest(selected));
        }
        await viewers.resume(notice);
        return { status: notice === usernameRequired ? "Which account? Ask the owner to specify a login or open the desktop and ask again." : notice };
      } catch {
        viewers.close();
        return { error: "Sign-in interrupted. Stop and restart the desktop before sharing." };
      }
    } finally {
      this.#attempts.delete(d.instance);
      cancelLoginSite(d.cdpPort);
      release();
    }
  }
}

// The owner sees the full notice. Only fixed outcomes can go to the remote driver.
export function loginOutcome(notice: string) {
  if (notice === verified) return "Account verified.";
  if (notice === signInSubmitted) return "Form submitted. Sign-in not confirmed.";
  return "Sign-in stopped.";
}

export function signIns(manager: DesktopManager) { return active.get(manager.root); }

// Bind a spoken “this one” to the option under the pointer when speech began.
export function loginAnswer(manager: DesktopManager, d: Desktop, scope: string) {
  const current = signIns(manager)?.current(d);
  const choice = current?.scope === scope ? current.choice : undefined;
  const pointing = choice?.pointing;
  return (words: string) => choice?.answer(words, pointing);
}

export async function requestSignIn(manager: DesktopManager, d: Desktop, request: Request) {
  try { return await signIns(manager)?.run(d, request) ?? { error: unavailable }; }
  catch { return { error: unavailable }; }
}
