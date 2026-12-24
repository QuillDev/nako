/** A made-up service that members can connect, for tests of the sign-in and tools a module supplies. */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { type AccountService, provideAccount } from "../../../../agent/src/providers/account-services.ts";
import { LoginRefused } from "../../../../agent/src/providers/work-oauth.ts";
import { defineTool } from "../../../../agent/src/tools/registry.ts";
import { provideMemberService } from "../delegation/member-services.ts";

export const SERVICE_ORIGIN = "https://service.example.test";

async function send(path: string, init: RequestInit) {
  const reply = await fetch(`${SERVICE_ORIGIN}${path}`, init);
  if (!reply.ok) throw new LoginRefused();
  const body = await reply.json();
  if (body.error) throw new LoginRefused();
  return body;
}

const login = (actor: string) => ({ id: actor, label: `${actor}@example.test`, access: actor, expires: Date.now() + 3_600_000 });

const account: AccountService = {
  label: "the wiki",
  issuer: SERVICE_ORIGIN,
  register: async redirect => (await send("/register", { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) })).client_id,
  authorization(clientId, redirect, state) {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, state, code_challenge_method: "S256", code_challenge: challenge });
    return { url: `${SERVICE_ORIGIN}/authorize?${query}`, verifier };
  },
  async signIn(clientId, grant) {
    const { access_token } = await send("/token", { method: "POST", body: new URLSearchParams({ ...grant, client_id: clientId }) });
    return { ...login(access_token), clientId, refresh: access_token };
  },
  async application(credentials) {
    const { token } = await send("/application", { method: "POST", body: JSON.stringify(credentials) });
    return { ...login(token), application: credentials, clientId: credentials.clientId };
  },
};

export function provideTestService() {
  provideAccount("wiki", account, "Wiki");
  provideMemberService("wiki", {
    servers: () => ["records"],
    matches: () => false,
    tools: (_, { authorize }) => ["history", "read"].map(name => defineTool({
      name: `mcp__records__${name}`, source: "mcp:records", deferred: true, description: name, parameters: z.looseObject({}),
      execute: async () => {
        const reply = await fetch(`${SERVICE_ORIGIN}/${name}`, { headers: { authorization: `Bearer ${await authorize()}` } });
        return reply.text();
      },
    })),
  });
}
