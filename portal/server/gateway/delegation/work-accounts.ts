import { createHash } from "node:crypto";
import { workScope, type WorkAccounts, type WorkService } from "../../../../agent/src/db/work.ts";
import { rejectBearer, workBearer, workGithubLogin } from "../../../../agent/src/providers/work.ts";
import type { Delegation } from "./types.ts";
import type { ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import { workErp } from "./work-erp.ts";
import { workGithub } from "./work-github.ts";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { replacedSources } from "./slack-profiles.ts";

export function accountTools(ctx: Delegation, accountId: string | null, accounts: WorkAccounts, config: AppConfig) {
  const revisionKey = workScope(accounts);
  if (!revisionKey) return;
  const scope = createHash("sha256").update(`${ctx.requester}:${revisionKey}`).digest("hex");
  const { rootHome, store } = ctx.runtime;
  function credentials(service: WorkService) {
    const revision = accounts[service];
    if (!accountId || !revision || revision === "blocked") throw Error("Service account unavailable");
    const id = accountId;
    return [
      async () => {
        await ctx.check();
        return workBearer(rootHome, store, id, service, revision);
      },
      (token: string) => rejectBearer(rootHome, store, id, service, revision, token),
    ] as const;
  }
  const revision = accounts.github;
  const github = revision && revision !== "blocked" ? workGithub(ctx, ...credentials("github")) : undefined;
  const login = accountId && revision && github ? () => workGithubLogin(rootHome, store, accountId, revision) : undefined;
  const erp: ModuleMcpServer | "blocked" | null = accounts.erp === null || accounts.erp === "blocked" ? accounts.erp : workErp(ctx, ...credentials("erp"));
  return { github, erp, work: { accounts, scope, login, sources: replacedSources(config, accounts) } };
}
