import { z } from "zod";

export const token = z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/);
const positive = z.int().positive();
export const client = z.string().trim().min(1).max(4096);
export const application = z.object({ clientId: client, clientSecret: client });
export const GoogleProduct = z.enum(["drive", "gmail", "calendar"]);
export type GoogleProduct = z.infer<typeof GoogleProduct>;
const GoogleConsent = z.object({ products: GoogleProduct.array().min(1), write: z.boolean().optional(), disclosure: z.literal(2).optional() });
export type GoogleConsent = z.infer<typeof GoogleConsent>;
export const WorkLogin = z.object({
  label: z.string().min(1), id: z.string().min(1), clientId: client.optional(),
  access: token, expires: positive.nullable(), refresh: token.optional(), application: application.optional(),
  google: GoogleConsent.extend({ domain: z.string() }).optional(),
});
export type WorkLogin = z.infer<typeof WorkLogin>;

// Never pass upstream bodies, request parameters or parsing errors through to the caller.
export class LoginRefused extends Error {}

async function send(url: string, init: RequestInit) {
  const options: BunFetchRequestInit = {
    ...init, headers: { Accept: "application/json", "User-Agent": "Nako", ...init.headers },
    proxy: false, verbose: false, redirect: "error", signal: AbortSignal.timeout(12_000),
  };
  const response = await fetch(url, options);
  if ([400, 401].includes(response.status)) throw new LoginRefused();
  if (!response.ok) throw new Error("Service unavailable");
  return response;
}

export async function request(url: string, init: RequestInit): Promise<unknown> {
  return (await send(url, init)).json();
}

export function post(url: string, data: unknown) {
  return request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

export async function githubLogin(access: string): Promise<WorkLogin> {
  if (access.length > 255 || !/^(?:github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)$/.test(access)) throw new LoginRefused();
  const reply = await send("https://api.github.com/user", { headers: { Authorization: `Bearer ${access}` } });
  const { id, login } = z.object({ id: positive, login: z.string().min(1) }).parse(await reply.json());
  const expiration = reply.headers.get("github-authentication-token-expiration");
  const expires = expiration ? Date.parse(expiration) : null;
  if (expires !== null && !Number.isFinite(expires)) throw new LoginRefused();
  return { id: String(id), label: `@${login}`, access, expires };
}
