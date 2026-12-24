import type { desktopManager, DiveLease, ModuleContext } from "../api.ts";
import { isControlLabel } from "./annotations.ts";
import { ownerMessage } from "./freefall.ts";

type Say = ModuleContext["prompt"];

const negatedLogin = /\b(?:don['’]?t|do not|never|stop|cancel|not)\b/i;
const loginPhrase = /\b(?:log(?:ging)?\s*(?:me\s*)?(?:back\s*)?in(?:to)?|sign(?:ing)?\s*(?:me\s*)?(?:back\s*)?in(?:to)?|login|signin|authenticate|switch (?:my )?accounts?)\b/i;

export function loginRequest(text: string) {
  const line = text.replace(/[\r\n\u0085]+/g, " ").trim();
  return line.length <= 400 && !negatedLogin.test(line) && loginPhrase.test(line);
}

export function signInHint(say: Say, deskName: string) {
  return say("dive.sign_in", { desktop: deskName });
}

export function takeoverSystemPrompt(say: Say, deskName: string, kind: string, nako: boolean, taskBrief?: string) {
  const tools = kind === "hypr"
    ? say("dive.tools_native", { desktop: deskName })
    : say("dive.tools_browser", { desktop: deskName });
  const parts = [
    say("dive.takeover", { desktop: deskName }),
    tools,
    say("dive.takeover_screen"),
    say("dive.takeover_progress"),
    say("dive.takeover_input"),
  ];
  if (!nako) parts.push(say("dive.takeover_step"));
  if (taskBrief) parts.push(say("dive.takeover_goal", { goal: JSON.stringify(taskBrief) }));
  parts.push(signInHint(say, deskName));
  return parts.join("\n\n");
}

function workBrief(say: Say, text: string, task?: string, context?: string) {
  const parts = [`${say("dive.background")} ${say("dive.worker")}`];
  if (context) parts.push(`Recent Dive conversation:\n${context}`);
  if (task) parts.push(`Task brief: ${JSON.stringify(task)}`);
  parts.push(`Owner request: ${JSON.stringify(text)}`);
  return parts.join("\n\n");
}

export function advice(text: string, step = false, allowHandoff = false) {
  const line = ownerMessage(text);
  const checked = allowHandoff ? line.replace(/\bnako_agent\s+handoff\b/gi, "") : line;
  if (line.length > 400 || /SECRET\s*:/i.test(line) || isControlLabel(checked) ||
      (step && /\b(?:approve|confirm)\b/i.test(line))) {
    throw new Error("Give only a short, non-sensitive update.");
  }
  return line;
}

export type DelegateMode = "work" | "desktop" | "private";
export type DelegateOptions = { mode?: DelegateMode; task?: string; context?: string; callerSessionId?: string };

type Driver = {
  ctx: ModuleContext;
  lease: DiveLease;
  manager: ReturnType<typeof desktopManager>;
  tasks: Map<string, DiveRequest>;
  client: { send(text: string, advice: boolean): void };
  enterTakeover(request: DiveRequest, task?: string, callerSessionId?: string): Promise<{ status: string } | { error: string }>;
};

export function canDirect({ desk }: DiveLease) {
  return !!desk;
}

export class DiveRequest {
  readonly id = crypto.randomUUID();
  readonly questions = new Set<string>();
  readonly replies = new Set<string>();
  mode: DelegateMode = "work";
  taskLabel = "";
  inPlace = false;
  get desktop() { return this.mode === "desktop" || this.mode === "private"; }
  get private() { return this.mode === "private"; }
  get chatId() { return `dive-${this.desktop ? "desk" : "work"}-${this.id}`; }
  get label() { return (this.taskLabel || this.text).slice(0, 120); }
  private work?: Promise<{ status: string } | { error: string }>;
  private updates: string[] = [];
  job?: string;
  ownerDelivery?: ReturnType<ModuleContext["chats"]["accept"]>;
  queued = false;
  finished = false;
  waitingForInput = false;
  askedOnTurn = false;
  watching = false;
  lastReport = "";
  resume?: string;
  driverRequest?: DiveRequest;
  privateDone?: ReturnType<typeof Promise.withResolvers<string>>;
  privateMove?: (sessionId: string) => void;
  privateAbort?: AbortController;
  desktopGrant?: { move(sessionId: string): void; release(): void };
  readonly reports = new Set<string>();
  constructor(readonly number: number, readonly text: string, public direct: boolean) {}

  delegate(driver: Driver, current: () => boolean, options: DelegateOptions = {}) {
    return this.work ??= this.start(driver, current, options);
  }

  /** Sends a correction to the thread already doing this work. */
  async update(driver: Driver, current: () => boolean, options: DelegateOptions) {
    const { ctx, tasks } = driver;
    const started = await this.work;
    const task = options.task?.trim();
    if (!this.job || !task) return started ?? { error: "Request changed." };
    if (!await ctx.isThread(this.job) || !current()) return { error: "Request changed." };
    const key = `${this.id}:${this.updates.length + 1}`;
    this.updates.push(key);
    this.finished = false;
    tasks.set(this.chatId, this);
    await ctx.sendToThread(this.job, ctx.prompt("dive.task_update", { task: JSON.stringify(task) }), key);
    return { status: "Sent to the thread already working on it." };
  }

  get delegated() { return !!this.work; }

  finishPrivate(notice: string) {
    if (this.finished) return;
    this.finished = true;
    this.waitingForInput = false;
    this.askedOnTurn = false;
    this.privateDone?.resolve(notice);
  }

  releaseGrant() {
    this.desktopGrant?.release();
    this.desktopGrant = undefined;
  }

  async cancel(ctx: ModuleContext, sharedChatId?: string) {
    this.privateAbort?.abort();
    this.finishPrivate("Handoff cancelled.");
    this.releaseGrant();
    if (!this.job) return;
    // A stop racing the first delivery must also stop the turn it starts.
    await this.work?.catch(() => undefined);
    for (const key of [this.id, ...this.updates]) await ctx.cancelDelivery(key);
    const targetChatId = this.private && sharedChatId ? sharedChatId : this.chatId;
    await ctx.chats.accept({ platform: "portal", chatId: targetChatId, userId: "owner", text: "/stop" }, {});
  }

  private async start(driver: Driver, current: () => boolean, options: DelegateOptions) {
    const { ctx, tasks } = driver;
    const task = options.task?.trim() || undefined;
    const mode = options.mode ?? "work";
    if (!current()) return { error: "Request changed." };
    this.taskLabel = task || this.text;
    // Both "private" and "desktop" take over the hosted desktop in-place inside the shared session.
    if (mode === "private" || mode === "desktop") {
      return canDirect(driver.lease)
        ? driver.enterTakeover(this, task, options.callerSessionId)
        : { error: mode === "private" ? "Sign in manually on this computer with Dive off." : "Desktop handoff requires a hosted desktop." };
    }
    this.mode = "work";
    const chat = await ctx.chats.ensure("portal", this.chatId, { title: "Dive: background task" });
    if (!await ctx.isThread(chat.id) || !current()) return { error: "Request changed." };
    this.job = chat.id;
    tasks.set(this.chatId, this);
    const brief = workBrief(ctx.prompt, this.text, task, options.context);
    await ctx.sendToThread(chat.id, brief, this.id);
    if (current() && tasks.has(this.chatId) && !this.reports.size) {
      driver.client.send(`[Nako] Task ${this.number} queued in Portal. Continue independent steps.`, true);
    }
    return { status: "Queued in Portal. Dive receives updates directly. Do not wait or repeat the task." };
  }
}
