export type Fields = Record<string, unknown>;

export type AuthJson = {
  providers?: Record<string, { tokens?: { access_token?: string; refresh_token?: string }; last_refresh?: string; [k: string]: unknown }>;
  credential_pool?: Record<string, Array<Record<string, unknown>>>;
  [key: string]: unknown;
};

export function object(value: unknown): Fields {
  return value && typeof value === "object" ? value as Fields : {};
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Decodes a JWT payload without verifying it (we only need exp and account claims). */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const json = Buffer.from(part.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function codexInfo(row: Fields) {
  const token = string(row.access_token);
  const claims = decodeJwtPayload(token) ?? {};
  const auth = object(claims["https://api.openai.com/auth"]);
  const email = string(object(claims["https://api.openai.com/profile"]).email) || string(claims.email);
  const userId = string(auth.chatgpt_user_id);
  const principal = userId || string(claims.sub) || email.toLowerCase();
  const org = string(auth.chatgpt_account_id) || string(row.account_id);
  const identity = principal || org ? JSON.stringify([principal, org]) : token;
  const id = string(row.id) || "primary";
  const label = email || string(row.label) || "ChatGPT";
  return { identity, userId, account: { id, label, email, plan: string(auth.chatgpt_plan_type), signed_in: Boolean(token) } };
}

/** Every ChatGPT login. The active one's own tokens win over the pool's copy of them. */
export function codexRows(auth: AuthJson): Fields[] {
  const rows = [...(auth.credential_pool?.["openai-codex"] ?? [])];
  const primary = auth.providers?.["openai-codex"]?.tokens;
  if (!primary?.access_token) return rows;
  const index = rows.findIndex(row => codexInfo(row).identity === codexInfo(primary).identity);
  if (index < 0) rows.unshift({ ...primary, id: "primary", source: "device_code" });
  else rows[index] = { ...rows[index], ...primary };
  return rows;
}
