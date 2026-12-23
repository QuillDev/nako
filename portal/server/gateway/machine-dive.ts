import type { z } from "zod";
import type { DesktopInput, SkydiveCommand } from "./desktops/request.ts";
import { desktopManager } from "./desktops/reaper.ts";
import { skydiveControl, type MachineLease } from "./desktops/viewer.ts";
import { hasLocalDive, signalingHelper } from "./modules/index.ts";
import type { NakoRuntime } from "./runtime.ts";
import { ValueError } from "../../protocol/portal-peer.ts";

type Input = z.infer<typeof DesktopInput>;
export type Display = MachineLease["display"];
export type Command = Extract<z.infer<typeof SkydiveCommand>, { kind: "direct" | "call" | "audio" | "cancel_task" }>;
type Control = NonNullable<ReturnType<typeof skydiveControl>>;

const gapMs = 1000;
const healthMs = 5000;
const waitMs = 20_000;

export async function machineControl(runtime: NakoRuntime, account: string) {
  if (account !== "default") return;
  const config = await runtime.config.get();
  if (config.modules?.desktops?.enabled && config.modules.skydive?.enabled && hasLocalDive() && signalingHelper()) {
    return skydiveControl(desktopManager(config, runtime.rootHome));
  }
}

// Input travels apart from the video, so a slow picture never holds up a click.
// Never report success to the model until the native app has applied it.
export class MachineDive {
  readonly #controller = new AbortController();
  readonly #lease: MachineLease;
  readonly #first = Promise.withResolvers<void>();
  #latest?: { image: string; at: number };
  #health = { since: performance.now(), frames: 0, bytes: 0, longestGapMs: 0 };
  #pending?: { sentAt?: number; events: Input[]; check: () => void; state: "queued" | "sent" | "applied"; resolve: () => void; reject: () => void };
  #wake?: () => void;

  constructor(display: Display, readonly control: Control, scope?: { account: string; id: string }) {
    this.#lease = {
      display, scope, signal: this.#controller.signal,
      capture: async () => {
        if (!this.#latest) await this.#first.promise;
        if (!this.#latest || performance.now() - this.#latest.at > 5000) throw new ValueError("No recent desktop frame");
        return this.#latest.image;
      },
      input: (events, check) => new Promise<void>((resolve, reject) => {
        if (this.#controller.signal.aborted || this.#pending) return reject();
        this.#pending = { events, check, state: "queued", resolve, reject };
        this.#wake?.();
      }),
    };
  }

  update(command?: Command) {
    const status = this.control(this.#lease, command);
    if (!status?.active) this.stop();
    return status ?? { active: false, message: "Dive stopped." };
  }

  /** Every few seconds, and at once when the video pauses. */
  #measure(bytes: number) {
    const now = performance.now();
    const gap = Math.round(now - (this.#latest?.at ?? now));
    if (gap >= gapMs) this.log("video_gap", { ms: gap });
    const health = this.#health;
    health.frames++;
    health.bytes += bytes;
    health.longestGapMs = Math.max(health.longestGapMs, gap);
    if (now - health.since < healthMs) return;
    const { since, ...sample } = health;
    this.log("video", { ms: Math.round(now - since), ...sample });
    this.#health = { since: now, frames: 0, bytes: 0, longestGapMs: 0 };
  }

  readonly log = (kind: string, data?: unknown) => this.#lease.log?.(kind, data);

  frame(image: string) {
    this.#measure(image.length);
    if (!this.#controller.signal.aborted) {
      this.#latest = { image, at: performance.now() };
      this.#first.resolve();
      this.#lease.frame?.(Buffer.from(image, "base64"));
    }
    if (this.#pending?.state === "applied") this.#settle(true);
    return this.update();
  }

  #settle(ok: boolean) {
    const pending = this.#pending!;
    this.#pending = undefined;
    const kinds = pending.events.map(e => e.kind);
    this.log("input", { kinds, ok, ms: Math.round(performance.now() - pending.sentAt!) });
    if (ok) return pending.resolve();
    // The computer applied nothing more and let go of everything, so the call can go on.
    console.warn("local Dive: input blocked on the shared computer:", kinds.join(" "));
    pending.reject();
  }

  /** Takes the receipt for the last batch and waits for the next one. Returns nothing if none comes. */
  async input(receipt?: boolean): Promise<Input[]> {
    const { signal } = this.#controller;
    if (signal.aborted) return [];
    const last = this.#pending;
    if (last?.state === "sent") {
      last.state = "applied";
      // The model must see what a click or key did before it acts again. Moving the pointer changes little.
      if (!receipt || last.events.every(e => e.kind === "motion")) this.#settle(!!receipt);
    } else if (receipt !== undefined) throw new ValueError("Unexpected Dive receipt");
    if (this.#pending?.state !== "queued") {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#wake = resolve;
      const timer = setTimeout(resolve, waitMs);
      await promise;
      clearTimeout(timer);
    }
    const next = this.#pending;
    if (signal.aborted || next?.state !== "queued") return [];
    // Safety or the frame age may have changed while this batch waited.
    try { next.check(); } catch {
      this.#pending = undefined;
      next.reject();
      return [];
    }
    next.state = "sent";
    next.sentAt = performance.now();
    return next.events;
  }

  stop(why?: unknown) {
    if (why && !this.#controller.signal.aborted) this.log("closed", why);
    this.#latest = undefined;
    this.#first.resolve();
    this.#controller.abort();
    this.#pending?.reject();
    this.#pending = undefined;
    this.#wake?.();
  }
}
