/** Sign-in, passkeys, the owner's name, push and inbox routes shared with Rune. */
import { z } from "zod";
import { Acknowledged, Me } from "../contracts.ts";

const text = z.string();
const id = text.min(1);
const time = z.number();

export const Passkey = z.object({ id, label: text, created_at: time, last_used_at: time.nullable(), current: z.boolean() });
export const SetOwnerName = z.object({ name: text });
export const OwnerName = z.object({ name: text });
export const InboxItem = z.object({ id: z.int(), chat: text, text, created_at: time });

export const PushKey = z.object({ key: text });
export const PushSubscriptionKeys = z.object({ p256dh: id, auth: id });
/** The browser's `PushSubscription.toJSON()`; the server only keeps the endpoint and keys. */
export const PushSubscription = z.object({ endpoint: text, expirationTime: time.nullish(), keys: PushSubscriptionKeys });

export const CredentialType = z.enum(["public-key"]);
export const Requirement = z.enum(["required"]);
export const AttestationConveyance = z.enum(["none"]);
export const PasskeyDescriptor = z.object({ type: CredentialType, id });

export const PasskeyRequestOptions = z.object({
  challenge: id, rpId: text, userVerification: Requirement, allowCredentials: PasskeyDescriptor.array(), timeout: z.int(),
});
export const LoginOptions = z.object({ challenge_id: id, publicKey: PasskeyRequestOptions });
export const PasskeyAssertion = z.object({ id: text, clientDataJSON: text, authenticatorData: text, signature: text });
export const LoginFinish = z.object({ challenge_id: text, credential: PasskeyAssertion });

export const RelyingParty = z.object({ id: text, name: text });
export const PasskeyUser = z.object({ id, name: text, displayName: text });
export const PasskeyParameters = z.object({ type: CredentialType, alg: z.int() });
export const AuthenticatorSelection = z.object({ residentKey: Requirement, userVerification: Requirement });
export const PasskeyCreationOptions = z.object({
  challenge: id, rp: RelyingParty, user: PasskeyUser, pubKeyCredParams: PasskeyParameters.array(),
  authenticatorSelection: AuthenticatorSelection, attestation: AttestationConveyance, excludeCredentials: PasskeyDescriptor.array(),
  timeout: z.int(),
});
/** `setup` is the one-time setup link token; a signed-in owner adding a passkey sends none. */
export const RegisterOptionsRequest = z.object({ setup: text.nullish() });
export const RegisterOptions = z.object({ challenge_id: id, publicKey: PasskeyCreationOptions });
export const PasskeyAttestation = z.object({ id: text, clientDataJSON: text, attestationObject: text });
/** A missing or empty `label` is saved as "passkey". */
export const RegisterFinish = z.object({ challenge_id: text, label: text.optional(), credential: PasskeyAttestation });

export const DesktopLinkRequest = z.object({ challenge: text });
export const DesktopCode = z.object({ code: id });
export const DesktopSessionQuery = z.object({ code: text, verifier: text });

export const endpoints = {
  "GET /api/me": { name: "get_me", response: Me },
  "POST /api/me/name": { name: "set_owner_name", body: SetOwnerName, response: OwnerName },
  "GET /api/passkeys": { name: "list_passkeys", response: Passkey.array() },
  "POST /api/passkeys/{id}/remove": { name: "remove_passkey", response: Acknowledged },
  "POST /api/logout": { name: "logout", response: Acknowledged },
  "GET /api/inbox": { name: "get_inbox", response: InboxItem.array() },
  "GET /api/push/key": { name: "get_push_key", response: PushKey },
  "POST /api/push/subscribe": { name: "subscribe_push", body: PushSubscription, response: Acknowledged },
  "POST /api/login/options": { name: "login_options", response: LoginOptions },
  "POST /api/login/finish": { name: "finish_login", body: LoginFinish, response: Acknowledged },
  "POST /api/register/options": { name: "register_options", body: RegisterOptionsRequest, response: RegisterOptions },
  "POST /api/register/finish": { name: "finish_register", body: RegisterFinish, response: Acknowledged },
  "POST /api/desktop/link": { name: "link_desktop", body: DesktopLinkRequest, response: DesktopCode },
  "GET /api/desktop/session": { name: "desktop_session", query: DesktopSessionQuery, response: "redirect" },
} as const;
