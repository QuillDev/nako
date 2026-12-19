import type { z } from "zod";
import type { DesktopInput } from "./desktops/request.ts";
import { hasLocalDive, signalingHelper, signalOffer, startLocalDive, type LocalDive } from "./modules/index.ts";
import type { NakoRuntime } from "./runtime.ts";
import { ValueError } from "../../protocol/portal-peer.ts";

type Input = z.infer<typeof DesktopInput>;
export type Display = { platform: "windows" | "macos"; width: number; height: number };

export async function canDive(runtime: NakoRuntime, account: string) {
  if (account !== "default") return false;
  const { modules } = await runtime.config.get();
  return !!(modules?.desktops?.enabled && modules.skydive?.enabled && hasLocalDive() && signalingHelper());
}

// The Portal sends one frame at a time. The response may carry one batch of input;
// never report success to the model until the native app has applied it.
export class MachineDive {
  readonly #controller = new AbortController();
  readonly #engine: LocalDive;
  #pending?: { events: Input[]; sent: boolean; resolve: () => void; reject: () => void };

  constructor(display: Display) {
    this.#engine = startLocalDive({
      ...display, signal: this.#controller.signal, signalOffer,
      input: events => new Promise<void>((resolve, reject) => {
        if (this.#controller.signal.aborted || this.#pending) return reject();
        this.#pending = { events, sent: false, resolve, reject };
      }),
      ended: () => this.stop(),
    });
  }

  send(text: string) { this.#engine.send(text); }

  frame(image: string, receipt?: boolean) {
    const pending = this.#pending;
    if (pending?.sent) {
      this.#pending = undefined;
      if (receipt) pending.resolve();
      else {
        pending.reject();
        this.stop();
      }
    } else if (receipt !== undefined && !this.#controller.signal.aborted) throw new ValueError("Unexpected Dive receipt");
    this.#engine.frame(Buffer.from(image, "base64"));
    const status = this.#engine.status();
    if (!status.active || !this.#pending) return { status };
    this.#pending.sent = true;
    return { status, events: this.#pending.events };
  }

  stop() {
    this.#controller.abort();
    this.#pending?.reject();
    this.#pending = undefined;
  }
}
