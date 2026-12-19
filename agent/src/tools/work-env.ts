import { createHash } from "node:crypto";
import { join } from "node:path";
import type { WorkAccounts } from "../db/work.ts";
import type { ToolContext } from "../providers/types.ts";
import { scratchDir } from "./shared.ts";

type GithubLogin = { access: string; id: string; label: string };

export type WorkAccess = {
  accounts: WorkAccounts;
  scope: string;
  sources: Set<string>;
  login?: () => Promise<GithubLogin>;
};

export function redactLogin(text: string, secrets: readonly string[]) {
  for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
  return text;
}

async function githubLogin(work: WorkAccess) {
  const login = await work.login?.().catch(() => undefined);
  if (!login?.access || !/^\d+$/.test(login.id) || !/^@[a-zA-Z0-9_-]+$/.test(login.label)) return;
  return login;
}

/** Per launch only. Never change the host login, repo configuration or persisted shell state. */
export async function workEnvironment(ctx: ToolContext, base: NodeJS.ProcessEnv = process.env) {
  const env = { ...base };
  const secrets: string[] = [];
  const work = ctx.work;
  // The ERP adapter supplies credentials at request time, not to subprocesses.
  if (work?.accounts.erp) {
    for (const key of Object.keys(env)) if (/^(NAKO_)?(ERP|FMS)_.*(TOKEN|SECRET|API_KEY)$/.test(key)) delete env[key];
  }
  const injected: string[] = [];
  if (work?.accounts.github) {
    const login = await githubLogin(work);
    const token = login?.access ?? "reconnect-GitHub";
    if (login) secrets.push(token, Buffer.from(`x-access-token:${token}`).toString("base64"));
    const author = login ? login.label.slice(1) : "disconnected";
    const email = login ? `${login.id}+${author}@users.noreply.github.com` : "disconnected@invalid";
    for (const key of ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITHUB_APP_CLIENT_SECRET", "GIT_CONFIG_PARAMETERS"]) delete env[key];
    const overlay: Record<string, string> = {
      GH_HOST: "github.com", GH_CONFIG_DIR: join(scratchDir(ctx.rootHome), "gh", work.scope),
      GH_TOKEN: token, GITHUB_TOKEN: token,
      GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: email,
    };
    gitConfig(overlay, Number(env.GIT_CONFIG_COUNT || 0), !!login);
    injected.push(...Object.keys(overlay));
    Object.assign(env, overlay);
  }
  await ctx.checkAccess?.();
  return { env, injected, secrets, fingerprint: secrets.length ? createHash("sha256").update(secrets[0]!).digest("hex") : "" };
}

function gitConfig(overlay: Record<string, string>, count: number, active: boolean) {
  const config = (key: string, value: string) => {
    overlay[`GIT_CONFIG_KEY_${count}`] = key;
    overlay[`GIT_CONFIG_VALUE_${count++}`] = value;
  };
  // Reset inherited helpers before installing a GitHub-only, non-storing helper.
  config("http.https://github.com/.extraHeader", "");
  config("credential.https://github.com.helper", "");
  config("credential.https://github.com.helper", active
    ? `!f() { if [ "$1" = get ]; then printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"; fi; }; f`
    : "!f() { echo quit=1; }; f");
  config("commit.gpgSign", "false");
  for (const url of ["git@github.com:", "github.com:", "ssh://github.com/", "ssh://git@github.com/", "ssh://git@github.com:22/", "ssh://git@ssh.github.com:443/", "git://github.com/", "http://github.com/"]) {
    config("url.https://github.com/.insteadOf", url);
  }
  overlay.GIT_CONFIG_COUNT = String(count);
}
