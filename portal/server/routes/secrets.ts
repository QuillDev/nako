/** Settings > Secrets: list, reveal, set, and remove routes. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { vaultVerification } from "../auth/vault-verification.ts";
import { privateWrite } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import {
  AgentPasskeyAssert, AgentPasskeyWrite, BitwardenImportWrite, SecretWrite, VaultLoginWrite, VerifiedPasskeyAssert, VerifiedPasskeyWrite,
} from "../contracts/settings.ts";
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
  const verification = vaultVerification(store, origin, cookie);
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
    "POST /api/agent-passkeys/verify/options": auth(verification.options),
    "POST /api/agent-passkeys/verify/save": auth(async (request) => {
      await available();
      const { proof, challenge, passkey } = await readBody(request, VerifiedPasskeyWrite);
      verification.finish(request, proof, { action: "save", origin: passkey.origin, rp_id: passkey.rp_id, challenge, target: passkey.credential_id });
      return json(await privateWrite(() => hub.saveAgentPasskey(passkey), passkey.private_key));
    }),
    "POST /api/agent-passkeys/verify/assert": auth(async (request) => {
      await available();
      const { proof, assertion } = await readBody(request, VerifiedPasskeyAssert);
      const { origin, rp_id, challenge, name, cross_origin } = assertion;
      if (!rp_id || cross_origin) throw httpError(400);
      verification.finish(request, proof, { action: "assert", origin, rp_id, challenge, target: name });
      return json(await hub.assertAgentPasskey(assertion, true));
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
