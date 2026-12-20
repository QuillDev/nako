/** Settings > Secrets: list, reveal, set, and remove routes. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { privateWrite } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { AgentPasskeyAssert, AgentPasskeyWrite, BitwardenImportWrite, SecretWrite, VaultLoginWrite } from "../contracts/settings.ts";
import { httpError, json, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export const MISSING_SECRETS = "The agent-secrets plugin isn't installed";

type SecretsHub = Pick<
  Hub,
  | "connected"
  | "secrets"
  | "secret"
  | "setSecret"
  | "createSecret"
  | "removeSecret"
  | "agentPasskeys"
  | "saveAgentPasskey"
  | "assertAgentPasskey"
  | "removeAgentPasskey"
  | "vaultLogins"
  | "saveVaultLogin"
  | "vaultLoginSecret"
  | "vaultLoginTotp"
  | "removeVaultLogin"
  | "importBitwarden"
>;

export function secretsRoutes(store: Store, origin: Origin, hub: SecretsHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const available = async () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
    const listed = await hub.secrets();
    if (listed === null) throw httpError(404, MISSING_SECRETS);
    return listed;
  };

  return {
    "GET /api/secrets": auth(async () => json(await available())),
    "GET /api/secrets/{name}": auth(async (_request, { name }) => {
      await available();
      const value = await hub.secret(name!);
      if (value === null) return json({ error: `No secret named ${name}` }, 404);
      return json({ name, value });
    }),
    "POST /api/secrets/{name}": auth(async (request, { name }) => {
      await available();
      const body = await readBody(request, SecretWrite);
      await privateWrite(() => hub.setSecret(name, body.value, body.note ?? null), body.value);
      return json({ ok: true });
    }),
    "POST /api/secrets/{name}/create": auth(async (request, { name }) => {
      await available();
      const body = await readBody(request, SecretWrite);
      const created = await privateWrite(() => hub.createSecret(name, body.value, body.note ?? null), body.value);
      if (!created) throw httpError(409, "Secret already exists");
      return json({ ok: true });
    }),
    "POST /api/secrets/{name}/remove": auth(async (_request, { name }) => {
      await available();
      return json({ removed: await hub.removeSecret(name) });
    }),
    "GET /api/agent-passkeys": auth(async () => {
      await available();
      return json(await hub.agentPasskeys());
    }),
    "POST /api/agent-passkeys": auth(async (request) => {
      await available();
      const body = await readBody(request, AgentPasskeyWrite);
      const saved = await privateWrite(() => hub.saveAgentPasskey(body), body.private_key);
      return json(saved);
    }),
    "POST /api/agent-passkeys/assert": auth(async (request) => {
      await available();
      const body = await readBody(request, AgentPasskeyAssert);
      return json(await hub.assertAgentPasskey(body));
    }),
    "POST /api/agent-passkeys/{name}/remove": auth(async (_request, { name }) => {
      await available();
      return json({ removed: await hub.removeAgentPasskey(name) });
    }),
    "GET /api/vault-logins": auth(async () => {
      await available();
      return json(await hub.vaultLogins());
    }),
    "POST /api/vault-logins": auth(async (request) => {
      await available();
      const body = await readBody(request, VaultLoginWrite);
      const saved = await privateWrite(() => hub.saveVaultLogin(body), body.password, body.totp_secret, body.notes);
      return json(saved);
    }),
    "POST /api/vault-logins/{id}/secret": auth(async (_request, { id }) => {
      await available();
      const secret = await hub.vaultLoginSecret(id);
      if (secret === null) return json({ error: "Login not found" }, 404);
      return json(secret);
    }),
    "POST /api/vault-logins/{id}/totp": auth(async (_request, { id }) => {
      await available();
      const totp = await hub.vaultLoginTotp(id);
      if (totp === null) return json({ error: "No OTP configured for this login" }, 404);
      return json(totp);
    }),
    "POST /api/vault-logins/{id}/remove": auth(async (_request, { id }) => {
      await available();
      return json({ removed: await hub.removeVaultLogin(id) });
    }),
    "POST /api/vault-logins/import/bitwarden": auth(async (request) => {
      await available();
      const body = await readBody(request, BitwardenImportWrite);
      const imported = await privateWrite(() => hub.importBitwarden(body.json), body.json);
      return json(imported);
    }),
  };
}
