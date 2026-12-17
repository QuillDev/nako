import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { ModelContext } from "../agent/agent-context.ts";
import type { SessionStore } from "../db/sessions.ts";
import { accountSettings, isAccountProvider } from "./accounts.ts";
import { AuthLoader } from "./auth.ts";
import type { FetchLike } from "./http.ts";
import { PROVIDERS, ProviderRegistry } from "./registry.ts";

export function memberHome(rootHome: string, accountId: string): string {
  if (typeof accountId !== "string" || accountId === "default" || !/^[A-Za-z0-9_-]+$/.test(accountId)) {
    throw new Error("Invalid member account");
  }
  return join(rootHome, "member-providers", createHash("sha256").update(accountId).digest("hex"));
}

export async function activeMemberHome(rootHome: string, store: Pick<SessionStore, "getKv">, accountId: string): Promise<string> {
  const root = memberHome(rootHome, accountId);
  const generation = await store.getKv(`portal:credential-generation:${accountId}`);
  return join(root, generation === null ? "initial" : z.uuidv4().parse(generation));
}

export { removeMemberAccount } from "./accounts.ts";

export function memberProviders(home: string) {
  return PROVIDERS.flatMap(({ id, label }) => {
    if (!isAccountProvider(id)) return [];
    const { login, accounts } = accountSettings(home, id);
    if (!accounts) return [];
    return [{ slug: id, label, kind: "signin" as const, login, connected: accounts.some(account => account.signed_in),
      accounts: accounts.map(account => Object.assign(account, { removable: true })) }];
  });
}

export function memberContext(home: string, fetchImpl: FetchLike = fetch): ModelContext {
  const direct: FetchLike = (input, init) => {
    const options: BunFetchRequestInit = { ...init, proxy: false, redirect: "error" };
    return fetchImpl(input, options);
  };
  const config = {};
  const auth = new AuthLoader({ rootHome: home, member: true, config, env: {}, agyCommand: null, fetch: direct });
  const registry = new ProviderRegistry({ auth, config, fetch: direct });
  return { auth, registry, config };
}
