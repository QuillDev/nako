import { createHash } from "node:crypto";
import { z } from "zod";
import type { SessionStore } from "./sessions.ts";

/** "github", "google" or the name of a module that connects a service. */
export type WorkService = string;
export const GOOGLE_CHAT = "google-private-";
// Never remove this marker on disconnect. The visible transcript spans handoffs.
export const GOOGLE_HISTORY = "portal:google-history:";
export const googleHistory = (account: string, chat: string) => `${GOOGLE_HISTORY}${account}:${chat}`;
type Store = Pick<SessionStore, "getKv">;
export const workKey = (accountId: string, service: WorkService) => `portal:work:${accountId}:${service}`;

// Revisions outlive the member vault. For GitHub and module services they block fallback to shared logins.
// A personal Google account sits alongside the shared accounts instead of replacing them.
export async function workRevision(store: Store, accountId: string, service: WorkService) {
  const value = await store.getKv(workKey(accountId, service));
  return value === null ? null : z.uuidv4().parse(value);
}

export type WorkAccounts = {
  github: string | null;
  google: string | null;
  /** Accounts for services that modules connect, by module name. Kept even while the module can't load. */
  services: Record<string, string>;
};

export const noAccounts = (): WorkAccounts => ({ github: null, google: null, services: {} });

export async function workAccounts(store: Pick<SessionStore, "kvWithPrefix">, accountId: string): Promise<WorkAccounts> {
  const prefix = workKey(accountId, "");
  const saved = Object.fromEntries((await store.kvWithPrefix(prefix)).map(({ key, value }) => [key.slice(prefix.length), z.uuidv4().parse(value)]));
  const { github = null, google = null, ...services } = saved;
  return { github, google, services };
}

/** The services whose shared login this person's own account replaces. */
export function replacedServices({ github, services }: WorkAccounts) {
  return Object.entries({ github, ...services }).filter(([, revision]) => revision && revision !== "blocked").map(([name]) => name);
}

/** Part of the chat key. Keep the order and the empty slot, or people lose their current chats. */
export function workScope({ github, google, services }: WorkAccounts) {
  const own = Object.keys(services).toSorted().map(name => services[name]!);
  if (!github && !google && !own.length) return "";
  return createHash("sha256").update(JSON.stringify([github, ...(own.length ? own : [null]), google])).digest("hex");
}
