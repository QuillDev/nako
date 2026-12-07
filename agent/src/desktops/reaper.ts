import { getRootHome, liveProfileConfig, type AppConfig } from "../config/index.ts";
import type { SessionStore } from "../db/sessions.ts";
import { type ChatLiveness, DesktopManager, type DesktopsConfig, reapDesktops } from "./manager.ts";

/** A chat counts as live while its newest session (after handoffs) is open and not archived. */
export function chatLiveness(store: SessionStore): ChatLiveness {
  return {
    live: async (id) => {
      const row = await store.liveSession(id);
      return row && row.ended_at === null && !row.archived ? { id: row.id } : null;
    },
    lastActivity: (id) => store.lastShownTimestamp(id),
  };
}

export function desktopsConfig(config: AppConfig | undefined): DesktopsConfig {
  return (config?.desktops ?? {}) as DesktopsConfig;
}

export function desktopManager(config: AppConfig | undefined, rootHome = getRootHome()): DesktopManager {
  return new DesktopManager(desktopsConfig(config), rootHome);
}

/** Checks chat-owned desktops every few minutes and closes the ones whose chat ended or went idle. */
export class DesktopReaper {
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;

  constructor(private readonly options: { profileHome: string; rootHome: string; store: SessionStore; config?: () => Promise<AppConfig> | AppConfig; everyMs?: number }) {}

  start() {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick(), this.options.everyMs ?? 5 * 60_000);
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async tick() {
    if (this.#running) return;
    this.#running = true;
    try {
      const config = this.options.config ? await this.options.config() : liveProfileConfig(this.options.profileHome);
      const manager = desktopManager(config, this.options.rootHome);
      if (manager.list().length === 0) return;
      const { stopped, purged } = await reapDesktops(manager, chatLiveness(this.options.store));
      if (stopped.length) console.log(`desktops: stopped idle ${stopped.join(", ")}`);
      if (purged.length) console.log(`desktops: purged ${purged.join(", ")} (their chats ended)`);
    } catch (error) {
      console.error("desktops: reaper failed", error);
    } finally {
      this.#running = false;
    }
  }
}
