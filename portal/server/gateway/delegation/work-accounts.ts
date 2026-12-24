import { createHash } from "node:crypto";
import { workScope, type WorkAccounts } from "../../../../agent/src/db/work.ts";
import { rejectBearer, workBearer, workGithubLogin, workGoogleInfo, workGoogleLogin } from "../../../../agent/src/providers/work.ts";
import type { Delegation } from "./types.ts";
import { memberService } from "./member-services.ts";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { replacedSources } from "./slack-profiles.ts";

export async function accountTools(ctx: Delegation, accountId: string | null, accounts: WorkAccounts, config: AppConfig) {
  const revisionKey = workScope(accounts);
  if (!revisionKey) return;
  const scope = createHash("sha256").update(`${ctx.requester}:${revisionKey}`).digest("hex");
  const { rootHome, store } = ctx.runtime;
  function credentials(service: string, revision: string) {
    if (!accountId) throw Error("Service account unavailable");
    const id = accountId;
    return {
      authorize: async () => {
        await ctx.check();
        return workBearer(rootHome, store, id, service, revision);
      },
      reject: (token: string) => rejectBearer(rootHome, store, id, service, revision, token),
    };
  }
  const ghRevision = accounts.github;
  const login = accountId && ghRevision && ghRevision !== "blocked" ? async () => {
    await ctx.check();
    return workGithubLogin(rootHome, store, accountId, ghRevision);
  } : undefined;
  const googleRevision = accounts.google;
  const google = accountId && googleRevision && googleRevision !== "blocked" ? async () => {
    await ctx.check();
    return workGoogleLogin(rootHome, store, accountId, googleRevision);
  } : undefined;
  const googleAccount = accountId && googleRevision && googleRevision !== "blocked"
    ? await workGoogleInfo(rootHome, store, accountId, googleRevision)
    : null;
  const tools = Object.entries(accounts.services).flatMap(([name, revision]) => {
    if (revision === "blocked" || !config.modules?.[name]?.enabled) return [];
    return memberService(name)?.tools(ctx, credentials(name, revision), config) ?? [];
  });
  return { tools, work: { accounts, scope, login, google, googleAccount, sources: replacedSources(config, accounts) } };
}
