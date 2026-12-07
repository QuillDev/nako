/** Settings write routes whose hub calls broadcast changes to open tabs. */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { httpError, json, jsonObject, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { MISSING_SECRETS } from "./secrets.ts";

type ChangesHub = Pick<Hub, "connected" | "mcpChange" | "mcpSignin" | "setProviderKey" | "removeProviderKey"
  | "startProviderSignin" | "providerSignin" | "finishAccountSignin" | "accountSignin" | "removeAccount"
  | "secrets" | "setSecret" | "removeSecret">;

const ok = () => json({ ok: true });

function quote(name: string) {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Scrub secret values before a backend failure reaches either the client or logs. */
function safeMessage(message: string, values: unknown[]): string {
  const needles = new Set<string>();
  function collect(value: unknown) {
    if (value == null) return;
    if (Array.isArray(value)) value.forEach(collect);
    else if (isRecord(value)) Object.values(value).forEach(collect);
    else {
      const text = String(value);
      if (text) needles.add(text);
      if (typeof value === "string" && text) {
        if (text.trim()) needles.add(text.trim());
        needles.add(JSON.stringify(text).slice(1, -1));
      }
    }
  }
  values.forEach(collect);
  if (!needles.size) return message;
  const pattern = [...needles].sort((a, b) => b.length - a.length).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return message.replace(new RegExp(pattern, "g"), "[redacted]");
}

async function privateWrite<T>(work: () => Promise<T>, ...values: unknown[]): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BadRequestError) throw new BadRequestError(safeMessage(error.message, values));
    throw error;
  }
}

async function poll(work: () => Promise<unknown>) {
  try {
    return json(await work());
  } catch (error) {
    if (error instanceof BadRequestError) return json({ error: error.message }, 404);
    throw error;
  }
}

async function signin(work: () => Promise<unknown>, logAction: string, fallback: string, values: unknown[] = []) {
  try {
    return json(await privateWrite(work, ...values));
  } catch (error) {
    if (error instanceof BadRequestError) throw error;
    const message = safeMessage(error instanceof Error ? error.message : String(error), values);
    console.warn(`portal: ${logAction}: ${message}`);
    return json({ error: message || fallback }, 502);
  }
}

export function changesRoutes(store: Store, origin: Origin, hub: ChangesHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const online = () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub;
  };
  const secrets = async () => {
    const active = online();
    if (await active.secrets() === null) throw httpError(404, MISSING_SECRETS);
    return active;
  };
  const routes: Record<string, Handler> = {
    "POST /api/mcp/catalog/{name}/install": async (request, { name }) => {
      const env = jsonObject(await readJson(request)).env;
      return json(await privateWrite(() => online().mcpChange("mcp_install", name, isRecord(env) ? env : {}), isRecord(env) ? env : null));
    },
    "POST /api/mcp/servers": async (request) => {
      const body = await readJson(request);
      if (!isRecord(body)) throw new BadRequestError("bad server");
      return json(await privateWrite(() => online().mcpChange("mcp_add", body), body.token, body.env));
    },
    "POST /api/mcp/servers/{name}/enabled": async (request, { name }) => {
      const enabled = Boolean(jsonObject(await readJson(request)).enabled);
      await online().mcpChange("mcp_set_enabled", name, enabled);
      return ok();
    },
    "POST /api/mcp/servers/{name}/remove": async (_request, { name }) => {
      await online().mcpChange("mcp_remove", name);
      return ok();
    },
    "POST /api/mcp/servers/{name}/tools": async (request, { name }) => {
      const body = jsonObject(await readJson(request));
      if (!Array.isArray(body.tools) || !Array.isArray(body.on)) throw new BadRequestError("bad tool list");
      await online().mcpChange("mcp_set_tools", name, body.tools.map(String), body.on.map(String));
      return ok();
    },
    "POST /api/mcp/servers/{name}/signin": async (_request, { name }) => {
      const redirect = `${origin.origin}/api/mcp/oauth/callback/${quote(name!)}`;
      return json(await online().mcpChange("mcp_start_signin", name, redirect));
    },
    "GET /api/mcp/signin/{flow}": async (_request, { flow }) => json(await online().mcpSignin(flow)),
    "POST /api/mcp/signin/{flow}/cancel": async (_request, { flow }) => {
      await online().mcpChange("mcp_cancel_signin", flow);
      return ok();
    },
    "POST /api/providers/{slug}/key": async (request, { slug }) => {
      const active = online();
      const value = jsonObject(await readJson(request)).value;
      await privateWrite(() => active.setProviderKey(slug, value), value);
      return ok();
    },
    "POST /api/providers/{slug}/remove": async (_request, { slug }) => {
      await online().removeProviderKey(slug);
      return ok();
    },
    "POST /api/providers/{slug}/signin": (_request, { slug }) => {
      const active = online();
      return signin(() => active.startProviderSignin(slug), "provider sign-in failed", "That sign-in didn't start");
    },
    "GET /api/providers/{slug}/signin/{session}": (_request, { slug, session }) => {
      const active = online();
      return poll(() => active.providerSignin(slug, session));
    },
    "GET /api/providers/{slug}/accounts/signin/{attempt}": (_request, { slug, attempt }) => {
      const active = online();
      return poll(() => active.accountSignin(slug, attempt));
    },
    "POST /api/providers/{slug}/accounts/signin/{attempt}/code": async (request, { slug, attempt }) => {
      const active = online();
      const body = jsonObject(await readJson(request));
      const code = body.code ?? null;
      return signin(() => active.finishAccountSignin(slug, attempt, code), "account sign-in failed", "That sign-in failed", [code]);
    },
    "POST /api/providers/{slug}/accounts/{account}/remove": async (_request, { slug, account }) => {
      await online().removeAccount(slug, account);
      return ok();
    },
    "POST /api/secrets/{name}": async (request, { name }) => {
      const active = await secrets();
      const body = jsonObject(await readJson(request));
      await privateWrite(() => active.setSecret(name, body.value, body.note ?? null), body.value);
      return ok();
    },
    "POST /api/secrets/{name}/remove": async (_request, { name }) => json({ removed: await (await secrets()).removeSecret(name) }),
  };
  return Object.fromEntries(Object.entries(routes).map(([key, handler]): [string, Handler] => [key, (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  }]));
}
