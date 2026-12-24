/** Members' own ERP sign-in. */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { AccountGrant, AccountService } from "./account-services.ts";
import { application, client, LoginRefused, post, request, token, type WorkLogin } from "./work-oauth.ts";

const ORIGIN = "https://fms-api.fragile.co";
const MCP = `${ORIGIN}/erp-gpt/mcp`;
const positive = z.int().positive();

async function register(redirect: string) {
  const reply = await post(`${MCP}/oauth/register`, {
    client_name: "Nako", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], token_endpoint_auth_method: "none",
  });
  return z.object({ client_id: client }).parse(reply).client_id;
}

function authorization(clientId: string, redirect: string, state: string) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(`${MCP}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirect, state, resource: MCP,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return { url: url.href, verifier };
}

async function identity(access: string, expires: number, personal = false) {
  // The ERP accepts a personal bearer on MCP only. Its passive session route doesn't rotate the token.
  const reply = await request(`${ORIGIN}/auth/session`, { headers: { Cookie: `fragile-fms-session=${access}` } });
  const user = z.object({ id: z.string().min(1), userName: z.string().min(1) });
  const auth = z.object({ refreshAvailableAt: z.iso.datetime().nullable(), expiresAt: z.iso.datetime().nullable() });
  const session = z.object({ application: z.object({ user }), auth: auth.optional() }).parse(reply);
  const { id, userName } = session.application.user;
  // OAuth rounds the refresh interval down to seconds. Asking too early returns
  // the same token, so use the issuer's precise rotation time when available.
  if (personal && session.auth?.refreshAvailableAt) {
    const refresh = Date.parse(session.auth.refreshAvailableAt);
    if (refresh > Date.now() && session.auth.expiresAt && refresh < Date.parse(session.auth.expiresAt)) expires = refresh;
  }
  return { id, label: userName, expires };
}

async function applicationLogin(credentials: z.infer<typeof application>): Promise<WorkLogin> {
  const app = application.parse(credentials);
  const now = Date.now();
  const reply = await post(`${ORIGIN}/auth/token/application`, app);
  const { data } = z.object({ data: z.object({ token, sessionTtlSeconds: positive }) }).parse(reply);
  const user = await identity(data.token, now + data.sessionTtlSeconds * 1000);
  return { ...user, application: app, clientId: app.clientId, access: data.token };
}

async function signIn(clientId: string,
  grant: AccountGrant,
): Promise<WorkLogin> {
  const body = new URLSearchParams({ ...grant, client_id: clientId, resource: MCP,
    grant_type: "code" in grant ? "authorization_code" : "refresh_token" });
  const now = Date.now();
  const reply = await request(`${MCP}/oauth/token`, { method: "POST", body });
  if (z.object({ error: z.string() }).safeParse(reply).success) throw new LoginRefused();
  const tokens = z.object({
    access_token: token, token_type: z.string().regex(/^bearer$/i),
    expires_in: positive, refresh_token: token.optional(),
  }).parse(reply);
  const user = await identity(tokens.access_token, now + tokens.expires_in * 1000, true);
  return { ...user, clientId, access: tokens.access_token, refresh: tokens.refresh_token };
}

export const erpAccount: AccountService = { label: "the ERP", issuer: ORIGIN, register, authorization, signIn, application: applicationLogin };
