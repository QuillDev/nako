/** Settings routes whose hub calls can tell open tabs to refresh. */
import { LinkConnectionError } from "../../../agent/src/transports/portal-peer.ts";
import type { Hub } from "../hub/api.ts";
import { PyValueError } from "../pyjson.ts";
import { httpError, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import { isDict, pyGet, pyJson, pyStr, pyTruthy, pyTypeName } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { MISSING_SECRETS } from "./secrets.ts";

type ChangesHub = Pick<Hub, "connected" | "mcpChange" | "mcpSignin" | "setProviderKey" | "removeProviderKey"
  | "startProviderSignin" | "providerSignin" | "finishAccountSignin" | "accountSignin" | "removeAccount"
  | "secrets" | "setSecret" | "removeSecret">;

const ok = () => json({ ok: true });

/** Python's `.get` on a non-object raises AttributeError, not ValueError. */
function dict(value: unknown) {
  if (!isDict(value)) throw new TypeError(`'${pyTypeName(value)}' object has no attribute 'get'`);
  return value;
}

/** urllib.parse.quote(name, safe='') also escapes the five punctuation marks JS leaves alone. */
function quote(name: string) {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Scrub values before a backend failure reaches either the guard or a sign-in warning. */
function safeMessage(message: string, values: unknown[]): string {
  const needles = new Set<string>();
  function collect(value: unknown) {
    if (value == null) return;
    if (Array.isArray(value)) value.forEach(collect);
    if (isDict(value)) (value instanceof Map ? [...value.values()] : Object.values(value)).forEach(collect);
    const text = pyStr(value);
    if (text) needles.add(text);
    if (typeof value === "string" && text) {
      if (text.trim()) needles.add(text.trim());
      needles.add(pyJson(text).slice(1, -1));
      needles.add(JSON.stringify(text).slice(1, -1));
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
    // Everything else is handled by the guard without printing the exception.
    if (error instanceof PyValueError) throw new PyValueError(safeMessage(error.message, values));
    throw error;
  }
}

async function poll(work: () => Promise<unknown>) {
  try {
    return json(await work());
  } catch (error) {
    if (error instanceof PyValueError) return json({ error: error.message }, 404);
    throw error;
  }
}

async function signin(work: () => Promise<unknown>, logAction: string, fallback: string, values: unknown[] = []) {
  try {
    return json(await privateWrite(work, ...values));
  } catch (error) {
    if (error instanceof PyValueError) throw error;
    const message = safeMessage(error instanceof Error ? error.message : pyStr(error), values);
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
      const env = pyGet(dict(await readJson(request, true)), "env");
      return json(await privateWrite(() => online().mcpChange("mcp_install", name, isDict(env) ? env : {}), isDict(env) ? env : null));
    },
    "POST /api/mcp/servers": async (request) => {
      const body = await readJson(request, true);
      if (!isDict(body)) throw new PyValueError("bad server");
      return json(await privateWrite(() => online().mcpChange("mcp_add", body), pyGet(body, "token"), pyGet(body, "env")));
    },
    "POST /api/mcp/servers/{name}/enabled": async (request, { name }) => {
      const enabled = pyGet(dict(await readJson(request, true)), "enabled");
      await online().mcpChange("mcp_set_enabled", name, pyTruthy(enabled));
      return ok();
    },
    "POST /api/mcp/servers/{name}/remove": async (_request, { name }) => {
      await online().mcpChange("mcp_remove", name);
      return ok();
    },
    "POST /api/mcp/servers/{name}/tools": async (request, { name }) => {
      const body = dict(await readJson(request, true));
      const tools = pyGet(body, "tools"), on = pyGet(body, "on");
      if (!Array.isArray(tools) || !Array.isArray(on)) throw new PyValueError("bad tool list");
      await online().mcpChange("mcp_set_tools", name, tools.map(pyStr), on.map(pyStr));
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
      const value = pyGet(dict(await readJson(request, true)), "value");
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
      const body = await readJson(request, true);
      const code = isDict(body) ? pyGet(body, "code") : null;
      // Python evaluates body.get inside the sign-in try, so non-dicts get a logged 502.
      return signin(async () => { dict(body); return active.finishAccountSignin(slug, attempt, code); }, "account sign-in failed", "That sign-in failed", [code]);
    },
    "POST /api/providers/{slug}/accounts/{account}/remove": async (_request, { slug, account }) => {
      await online().removeAccount(slug, account);
      return ok();
    },
    "POST /api/secrets/{name}": async (request, { name }) => {
      const active = await secrets();
      const body = dict(await readJson(request, true));
      const value = pyGet(body, "value");
      await privateWrite(() => active.setSecret(name, value, pyGet(body, "note")), value);
      return ok();
    },
    "POST /api/secrets/{name}/remove": async (_request, { name }) => json({ removed: await (await secrets()).removeSecret(name) }),
  };
  return Object.fromEntries(Object.entries(routes).map(([key, handler]): [string, Handler] => [key, (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  }]));
}
