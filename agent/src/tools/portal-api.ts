import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PortalApiCall = (method: string, path: string, body?: unknown) => Promise<unknown>;

export function makePortalCaller(portalDir: string): PortalApiCall {
  return async (method, path, body) => {
    const urlPath = join(portalDir, "local-url");
    const tokenPath = join(portalDir, "local-token");
    if (!existsSync(urlPath) || !existsSync(tokenPath)) {
      throw new Error(`Portal loopback API isn't configured (${urlPath} missing)`);
    }
    const base = readFileSync(urlPath, "utf8").trim().replace(/\/$/, "");
    const token = readFileSync(tokenPath, "utf8").trim();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Portal API ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as unknown) : { ok: true };
  };
}
