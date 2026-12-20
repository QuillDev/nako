import { z } from "zod";
import { defineTool, loginOutcome, type ModuleContext, type ToolContext } from "../api.ts";

const brief = "Coordinate the owner's pending private sign-in on the connected Dive desktop. Call skydive_sign_in once, with no arguments. The private viewer handles choices and required verification. Never request details, retry or use another method. Report only the returned outcome. A submission is not a verified login.";

// Only the local request holds the target and account. The agent can take this
// one operation while the viewer is paused, never select or change its inputs.
export class LoginTask {
  readonly cancel = new AbortController();
  readonly chatId = `dive-login-${crypto.randomUUID()}`;
  private readonly ready = Promise.withResolvers<AbortSignal | undefined>();
  private readonly outcome = Promise.withResolvers<string>();
  private pending?: { session: string; signal: AbortSignal };
  constructor(private readonly ctx: ModuleContext) {}

  async coordinate(signal: AbortSignal) {
    if (signal.aborted) return;
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const stop = () => this.ready.resolve(undefined);
    waiting.addEventListener("abort", stop);
    void this.start(waiting).then(stop, stop);
    try { return await this.ready.promise; }
    finally {
      waiting.removeEventListener("abort", stop);
      this.pending = undefined;
    }
  }

  private async start(signal: AbortSignal) {
    const chat = { platform: "portal", chatId: this.chatId, userId: "owner" };
    const { id } = await this.ctx.chats.ensure(chat.platform, chat.chatId, { title: "Dive: private sign-in" });
    if (!await this.ctx.isThread(id) || signal.aborted) return;
    this.pending = { session: id, signal };
    const turn = await this.ctx.chats.accept({ ...chat, sender: { type: "agent", id: "dive" }, text: brief });
    await turn.done;
  }

  async take(call: ToolContext) {
    const pending = this.pending;
    if (!pending || !call.signal || call.accountId !== "default" || call.platform !== "portal" || call.restricted ||
        call.coworkerAccess || call.coworker || call.work || call.checkJob || call.sessionId !== pending.session ||
        !await this.ctx.isThread(pending.session) || (await this.ctx.chats.find("portal", this.chatId))?.id !== pending.session ||
        this.pending !== pending || pending.signal.aborted || call.signal.aborted) return { error: "No pending sign-in." };
    this.pending = undefined;
    this.ready.resolve(call.signal);
    return { status: await this.outcome.promise };
  }

  finish(notice: string) {
    this.outcome.resolve(loginOutcome(notice));
  }
}

export function loginTool(sessions: Map<string, { login?: LoginTask }>) {
  return defineTool({
    name: "skydive_sign_in",
    description: "Coordinate the single pending private operation in a Dive sign-in task. No desktop, account or credential inputs.",
    parameters: z.strictObject({}),
    execute: async (_, call) => {
      const task = [...sessions.values()].find(s => s.login?.chatId === call.chatId)?.login;
      return task ? task.take(call) : { error: "No pending sign-in." };
    },
  });
}
