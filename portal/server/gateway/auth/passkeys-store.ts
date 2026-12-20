/** Encrypted Nako passkey storage layered on SecretsVault under the PASSKEY_ prefix. */
import { z } from "zod";
import { checkSecretName, type SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { filterLogins, type CredentialProvider, type LoginSecret, type LoginSummary, type ProviderListResult } from "./providers.ts";

export const PASSKEY_PREFIX = "PASSKEY_";
export const NAKO_PROVIDER_ID = "nako";
export const NAKO_PROVIDER_TITLE = "Nako Passkeys";

export const StoredPasskeySchema = z.object({
  v: z.literal(1),
  kind: z.literal("nako_passkey"),
  rpId: z.string().min(1).max(255),
  origin: z.string().min(1).max(512),
  account: z.string().min(1).max(200).nullable(),
  label: z.string().min(1).max(100),
  credentialId: z.string().min(1),
  privateKey: z.string().min(1),
  userHandle: z.string().nullable(),
  isResidentCredential: z.boolean(),
  signCount: z.number().int().min(0),
  backupEligibility: z.boolean().optional(),
  backupState: z.boolean().optional(),
  userName: z.string().max(200).optional(),
  userDisplayName: z.string().max(200).optional(),
  createdAt: z.number(),
  lastUsedAt: z.number().optional(),
});

export type StoredPasskey = z.infer<typeof StoredPasskeySchema>;

export type PasskeyEntry = {
  name: string;
  note: string;
  record: StoredPasskey;
};

export type PasskeySummary = {
  name: string;
  rp_id: string;
  origin: string;
  account: string | null;
  label: string;
  sign_count: number;
  is_resident: boolean;
  created_at: number;
  last_used_at: number | null;
  note: string;
};

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isValidRpId(rpId: string): boolean {
  const clean = rpId.trim().toLowerCase();
  if (!clean || clean.length > 255) return false;
  if (clean.includes(":") || IPV4_RE.test(clean)) return false;
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(clean);
}

/** WebAuthn effective domain match: exact host or subdomain of rpId; localhost matches exact only. */
export function rpIdMatchesHost(rpId: string, hostname: string): boolean {
  const rp = rpId.trim().toLowerCase().replace(/\.$/, "");
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!isValidRpId(rp) || !host) return false;
  if (rp === "localhost") return host === "localhost";
  return host === rp || host.endsWith(`.${rp}`);
}

export function isAllowedPasskeyUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return { ok: false, reason: "Invalid page URL" };
  const host = parsed.hostname.toLowerCase();
  const isLocalhost = parsed.protocol === "http:" && host === "localhost";
  if (parsed.protocol !== "https:" && !isLocalhost) {
    return { ok: false, reason: "Passkeys require an HTTPS page (or http://localhost for local testing)" };
  }
  return { ok: true, url: parsed };
}

function slugify(text: string): string {
  return text
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
}

function normalizePasskeyName(name: string): string {
  const valid = checkSecretName(name);
  if (!valid.startsWith(PASSKEY_PREFIX) || valid.length <= PASSKEY_PREFIX.length) {
    throw new Error(`Passkey secret names must start with ${PASSKEY_PREFIX}`);
  }
  return valid;
}

function accountMatches(record: StoredPasskey, expected: string): boolean {
  const want = expected.trim().toLowerCase();
  if (!want) return true;
  return record.account?.trim().toLowerCase() === want || record.userName?.trim().toLowerCase() === want;
}

export function toPasskeySummary(name: string, note: string, record: StoredPasskey): PasskeySummary {
  return {
    name,
    rp_id: record.rpId,
    origin: record.origin,
    account: record.account ?? record.userName ?? null,
    label: record.label,
    sign_count: record.signCount,
    is_resident: record.isResidentCredential,
    created_at: record.createdAt,
    last_used_at: record.lastUsedAt ?? null,
    note,
  };
}

export function toLoginSummary(entry: PasskeyEntry): LoginSummary {
  const { record } = entry;
  const account = record.account ?? record.userName ?? null;
  return {
    provider: NAKO_PROVIDER_ID,
    id: entry.name,
    name: `${record.rpId} (${record.label})`,
    username: account,
    uris: [record.origin],
    methods: ["passkey"],
    passkey_rp_ids: [record.rpId],
  };
}

function parseEntry(name: string, note: string, raw: string | null): PasskeyEntry | null {
  if (!raw || !name.startsWith(PASSKEY_PREFIX)) return null;
  try {
    const parsed = StoredPasskeySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return { name, note, record: parsed.data };
  } catch {
    return null;
  }
}

function formatNote(rpId: string, account: string | null, label: string): string {
  const who = account ? ` (${account})` : "";
  return `Passkey for ${rpId}${who} - ${label}`.slice(0, 500);
}

export class PasskeyStore implements CredentialProvider {
  readonly id = NAKO_PROVIDER_ID;
  readonly title = NAKO_PROVIDER_TITLE;
  readonly #vault: SecretsVault;

  constructor(vault: SecretsVault) {
    this.#vault = vault;
  }

  #allEntries(): PasskeyEntry[] {
    const out: PasskeyEntry[] = [];
    for (const meta of this.#vault.list()) {
      if (!meta.name.startsWith(PASSKEY_PREFIX)) continue;
      const entry = parseEntry(meta.name, meta.note, this.#vault.get(meta.name));
      if (entry) out.push(entry);
    }
    return out;
  }

  list(query?: string): PasskeySummary[] {
    const q = query?.trim().toLowerCase();
    return this.#allEntries()
      .map((e) => toPasskeySummary(e.name, e.note, e.record))
      .filter((s) => {
        if (!q) return true;
        return [s.name, s.rp_id, s.origin, s.account ?? "", s.label, s.note]
          .some((field) => field.toLowerCase().includes(q));
      });
  }

  async listLogins(options: { query?: string; refresh?: boolean } = {}): Promise<ProviderListResult> {
    const items = this.#allEntries().map(toLoginSummary);
    const { logins, total } = filterLogins(items, options.query);
    return { logins, total, cached: true, synced_at: Date.now() };
  }

  async getLoginSecret(itemId: string): Promise<LoginSecret> {
    const entry = this.get(itemId);
    if (!entry) throw new Error(`No Nako passkey stored as ${itemId}`);
    return {
      provider: this.id,
      id: entry.name,
      name: `${entry.record.rpId} (${entry.record.label})`,
      username: entry.record.account ?? entry.record.userName ?? null,
      password: null,
      totpSecret: null,
      uris: [entry.record.origin],
      passkeyRpIds: [entry.record.rpId],
    };
  }

  get(name: string): PasskeyEntry | null {
    const valid = normalizePasskeyName(name);
    const meta = this.#vault.about(valid);
    if (!meta) return null;
    return parseEntry(valid, meta.note, this.#vault.get(valid));
  }

  find(hostname: string, account?: string | null): PasskeyEntry[] {
    return this.#allEntries().filter((e) => {
      if (!rpIdMatchesHost(e.record.rpId, hostname)) return false;
      if (account && !accountMatches(e.record, account)) return false;
      return true;
    });
  }

  #chooseName(rpId: string, account: string | null, credentialId: string, requested?: string): string {
    if (requested) {
      const valid = normalizePasskeyName(requested);
      const existing = this.#vault.about(valid);
      if (existing) {
        const parsed = parseEntry(valid, existing.note, this.#vault.get(valid));
        if (!parsed) throw new Error(`Secret ${valid} already exists and is not a Nako passkey`);
        if (parsed.record.credentialId !== credentialId) {
          throw new Error(`Passkey ${valid} already exists for another credential; omit name or pick a new one`);
        }
      }
      return valid;
    }

    const rpSlug = slugify(rpId).slice(0, 32) || "SITE";
    const acctSlug = account ? slugify(account).slice(0, 20) : "";
    const base = `${PASSKEY_PREFIX}${rpSlug}${acctSlug ? `_${acctSlug}` : ""}`.slice(0, 60);

    for (let i = 1; i < 100; i++) {
      const candidate = i === 1 ? base : `${base.slice(0, 63 - String(i).length)}_${i}`;
      const existing = this.#vault.about(candidate);
      if (!existing) return candidate;
      const parsed = parseEntry(candidate, existing.note, this.#vault.get(candidate));
      if (parsed?.record.credentialId === credentialId) return candidate;
    }
    throw new Error("Could not allocate a unique passkey secret name");
  }

  save(input: {
    name?: string;
    rpId: string;
    origin: string;
    account: string | null;
    label: string;
    credentialId: string;
    privateKey: string;
    userHandle: string | null;
    isResidentCredential: boolean;
    signCount: number;
    backupEligibility?: boolean;
    backupState?: boolean;
    userName?: string;
    userDisplayName?: string;
  }): PasskeySummary {
    if (!isValidRpId(input.rpId)) throw new Error(`Invalid WebAuthn RP ID: ${input.rpId}`);
    const now = Date.now();
    const record: StoredPasskey = StoredPasskeySchema.parse({
      v: 1,
      kind: "nako_passkey",
      rpId: input.rpId.trim().toLowerCase(),
      origin: input.origin,
      account: input.account?.trim() || input.userName?.trim() || null,
      label: input.label.trim() || "nako agent",
      credentialId: input.credentialId,
      privateKey: input.privateKey,
      userHandle: input.userHandle,
      isResidentCredential: input.isResidentCredential,
      signCount: Math.max(0, Math.trunc(input.signCount)),
      ...(input.backupEligibility !== undefined ? { backupEligibility: input.backupEligibility } : {}),
      ...(input.backupState !== undefined ? { backupState: input.backupState } : {}),
      ...(input.userName ? { userName: input.userName } : {}),
      ...(input.userDisplayName ? { userDisplayName: input.userDisplayName } : {}),
      createdAt: now,
    });
    const secretName = this.#chooseName(record.rpId, record.account, record.credentialId, input.name);
    const note = formatNote(record.rpId, record.account, record.label);
    this.#vault.put(secretName, JSON.stringify(record), { origin: "agent", note });
    return toPasskeySummary(secretName, note, record);
  }

  updateSignCount(name: string, signCount: number, backupState?: boolean): PasskeySummary | null {
    const entry = this.get(name);
    if (!entry) return null;
    const next: StoredPasskey = {
      ...entry.record,
      signCount: Math.max(entry.record.signCount, Math.trunc(signCount)),
      ...(backupState !== undefined ? { backupState } : {}),
      lastUsedAt: Date.now(),
    };
    this.#vault.put(entry.name, JSON.stringify(next), { origin: "agent", note: entry.note });
    return toPasskeySummary(entry.name, entry.note, next);
  }
}
