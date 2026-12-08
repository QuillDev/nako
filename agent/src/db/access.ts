/**
 * Who may talk to Nako on Slack and Discord, per profile, kept in the kv table so a change applies
 * to the next message without a restart. Each list starts from the .env or profile config value.
 */
import type { SessionStore } from "./sessions.ts";

export const ACCESS_LISTS = {
  "slack-users": "Slack user ids that may talk to Nako; empty means anyone",
  "slack-admins": "Slack user ids that may run slash commands",
  "discord-users": "Discord user ids that may talk to Nako; empty means anyone",
  "discord-owners": "Discord user ids that get the full agent; everyone else is a guest. Empty means every allowed user",
} as const;

export type AccessList = keyof typeof ACCESS_LISTS;

const key = (profile: string, list: AccessList) => `access:${profile}:${list}`;

export class AccessStore {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  async get(profile: string, list: AccessList): Promise<string[]> {
    const raw = await this.#store.getKv(key(profile, list));
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  async add(profile: string, list: AccessList, ids: string[]): Promise<string[]> {
    const next = [...new Set([...await this.get(profile, list), ...ids])];
    await this.#store.setKv(key(profile, list), JSON.stringify(next));
    return next;
  }

  async remove(profile: string, list: AccessList, ids: string[]): Promise<string[]> {
    const next = (await this.get(profile, list)).filter((id) => !ids.includes(id));
    await this.#store.setKv(key(profile, list), JSON.stringify(next));
    return next;
  }

  /** Copies each list's old file value in once; a list already in the database is left alone. */
  async seed(profile: string, lists: Record<AccessList, string[]>): Promise<void> {
    for (const [list, ids] of Object.entries(lists) as Array<[AccessList, string[]]>) {
      if (await this.#store.getKv(key(profile, list)) === null) await this.#store.setKv(key(profile, list), JSON.stringify(ids));
    }
  }
}
