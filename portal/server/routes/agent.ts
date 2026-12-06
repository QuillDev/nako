/**
 * The agent-backed reads and settings that keep no hub state, answering as server.py does: the
 * profile list, model options, usage and its resets, turn timings, gateway log, agent errors and the
 * slash commands. Each is the sign-in check, the request's own checks, then one or two agent calls.
 */
import type { AgentCall } from "../agent-link.ts";
import { PyValueError } from "../pyjson.ts";
import { HttpError, httpError, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import { isDict, PyFloat, pyGet, pyLen, pyStr, pyStrip, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { pyFloatOf } from "../voice/voice.ts";
import { fileResponse } from "./static.ts";

const MAX_SAFE = 2 ** 53;
const ASCII_DECIMAL = /^[0-9]+$/;
const SAFE_DOC_ASSET_NAME = /^[A-Za-z0-9._-]+$/;
const DOC_ASSET_CACHE = "private, max-age=86400";
const quoteFilename = (name: string) =>
  Array.from(Buffer.from(name, "utf8"), (b) =>
    /[A-Za-z0-9_.\-~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");
/** `web.HTTPxxx(text=raw, content_type="application/json")`, the body written by hand. */
const rawJsonError = (status: number, body: string) => new HttpError(new Response(body, { status, headers: { "Content-Type": "application/json; charset=utf-8" } }));

/** `float(raw) if raw else None`, with -1 where float() refuses, as the handlers read a cursor. */
function cursor(raw: string | null) {
  if (!raw) return null;
  try {
    return pyFloatOf(raw);
  } catch (error) {
    if (error instanceof PyValueError) return -1;
    throw error;
  }
}

/** A Python float as it goes over the link: 5.0 stays a float. */
const float = (value: number | null) => (value !== null && Number.isInteger(value) ? new PyFloat(value) : value);

/** `int(raw)` of an ASCII decimal: past 2**53 it stays exact. */
const int = (raw: string) => {
  const value = BigInt(raw);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
};

const timingsGone = () => rawJsonError(404, '{"error":"This Nako records no turn timing"}');

export function agentRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const query = (request: Request) => new URL(request.url).searchParams;

  /** `_timings`: a ValueError from the agent (a Nako that records no timing) is a 404. */
  async function timings(method: string, ...args: unknown[]) {
    try {
      return await call(method, ...args);
    } catch (error) {
      if (error instanceof PyValueError) throw timingsGone();
      throw error;
    }
  }

  /** Stop or purge one desktop; an unknown name or a refused purge (pinned) is a 400. */
  async function desktopAction(request: Request, method: "desktop_stop" | "desktop_purge", name: string) {
    signedIn(request);
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw rawJsonError(400, '{"error":"Invalid desktop name"}');
    try {
      return json(await call(method, name));
    } catch (error) {
      if (error instanceof PyValueError) throw rawJsonError(400, JSON.stringify({ error: error.message }));
      throw error;
    }
  }

  return {
    "GET /api/profile": async (request) => {
      signedIn(request);
      return json(await call("profiles"));
    },
    "GET /api/model/options": async (request) => {
      signedIn(request);
      const params = query(request);
      const provider = params.get("provider") ?? "", model = params.get("model") ?? "";
      if (!provider || !model) throw new HttpError(new Response("Pick a provider and model", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
      return json(await call("model_options", provider, model));
    },
    "GET /api/usage": async (request) => {
      signedIn(request);
      const providers = await call("usage");
      if (providers === null || providers === undefined) throw httpError(404, "model-controls is not enabled");
      return json({ providers });
    },
    "POST /api/usage/reset": async (request) => {
      signedIn(request);
      const body = await readJson(request);
      const provider = isDict(body) ? pyGet(body, "provider") : null;
      if (!isDict(body) || typeof provider !== "string" || !pyStrip(provider)) throw httpError(400, "Pick a provider");
      const given = pyGet(body, "account");
      const account = typeof given === "string" ? given : "";
      const force = pyGet(body, "force", false);
      if (typeof force !== "boolean") throw httpError(400, "Reset confirmation must be true or false");
      const picked = pyGet(body, "grant");
      const grant = typeof picked === "string" ? picked : "";
      const args = grant ? [pyStrip(provider), account, force, grant] : [pyStrip(provider), account, force];
      const result = await call("use_reset", ...args);
      if (result === null || result === undefined) throw httpError(404, "usage resets are not supported");
      // result.get(...) on anything but a dict is an AttributeError: a 500.
      if (!isDict(result)) throw new TypeError("use_reset answered something other than a dict");
      const message = pyGet(result, "message");
      if (!pyTruthy(pyGet(result, "redeemed"))) throw httpError(400, pyStr(pyTruthy(message) ? message : "Could not redeem reset"));
      const providers = await call("usage");
      return json({ message: pyStr(pyTruthy(message) ? message : ""), providers: pyTruthy(providers) ? providers : [] });
    },
    "GET /api/errors": async (request) => {
      signedIn(request);
      const params = query(request);
      const raw = params.get("before");
      if (raw !== null && (!ASCII_DECIMAL.test(raw) || raw.length > 16 || !(BigInt(raw) > 0n && BigInt(raw) < 2n ** 53n))) {
        throw rawJsonError(400, '{"error":"Invalid error cursor"}');
      }
      const before = raw ? Number(raw) : null;
      const shell = params.get("shell") !== "0";
      return json(await (shell ? call("agent_errors", before) : call("agent_errors", before, false)));
    },
    "GET /api/timings": async (request) => {
      signedIn(request);
      const params = query(request);
      const session = params.get("session") || null;
      const before = cursor(params.get("before"));
      if ((session && pyLen(session) > 200) || (before !== null && !(before > 0 && before < MAX_SAFE))) {
        throw rawJsonError(400, '{"error":"Invalid timings request"}');
      }
      return json(await timings("turn_timings", session, float(before)));
    },
    "GET /api/timings/{turn}": async (request, params) => {
      signedIn(request);
      const raw = params.turn!;
      if (!ASCII_DECIMAL.test(raw) || raw.length > 16) throw rawJsonError(400, '{"error":"Invalid turn"}');
      const turn = await timings("turn_timeline", int(raw));
      if (turn === null || turn === undefined) throw rawJsonError(404, '{"error":"No timing saved for that turn"}');
      return json(turn);
    },
    "GET /api/gateway/log": async (request) => {
      signedIn(request);
      const params = query(request);
      const filters: Record<string, unknown> = {};
      for (const name of ["platform", "channel", "user", "kind", "text"]) {
        const values = params.getAll(name).filter(Boolean);
        if (values.length === 0) continue;
        if (values.some((value) => value.length > 200) || values.length > 100) throw rawJsonError(400, '{"error":"Invalid gateway log request"}');
        // Platforms and people take several values, any of which may match; the rest take one.
        filters[name] = name === "platform" || name === "user" ? values : values[0];
      }
      if (params.get("to") === "nako") filters.to = true;
      const before = cursor(params.get("before"));
      if (before !== null && !(before > 0 && before < MAX_SAFE)) throw rawJsonError(400, '{"error":"Invalid gateway log request"}');
      if (before !== null) filters.before = before;
      return json(await call("gateway_log", filters));
    },
    "GET /api/gateway/filters": async (request) => {
      signedIn(request);
      return json(await call("gateway_filters"));
    },
    "GET /api/gateway/message": async (request) => {
      signedIn(request);
      const params = query(request);
      const platform = params.get("platform") || "", channel = params.get("channel") || "", message = params.get("message") || "";
      if (!/^[a-z]{1,20}$/.test(platform) || !channel || channel.length > 200 || !message || message.length > 200) {
        throw rawJsonError(400, '{"error":"Invalid message request"}');
      }
      try {
        return json(await call("gateway_message", platform, channel, message));
      } catch (error) {
        if (error instanceof PyValueError) throw rawJsonError(404, '{"error":"No message with that id"}');
        throw error;
      }
    },
    "GET /api/gateway/context": async (request) => {
      signedIn(request);
      const params = query(request);
      const platform = params.get("platform") || "", channel = params.get("channel") || "", message = params.get("message") || "";
      const dir = params.get("dir") || "around";
      if (!/^[a-z]{1,20}$/.test(platform) || !channel || channel.length > 200 || !message || message.length > 200 || !/^(around|older|newer)$/.test(dir)) {
        throw rawJsonError(400, '{"error":"Invalid context request"}');
      }
      try {
        return json(await call("gateway_context", platform, channel, message, dir));
      } catch (error) {
        if (error instanceof PyValueError) throw rawJsonError(404, '{"error":"No message with that id"}');
        throw error;
      }
    },
    "GET /api/commands": async (request) => {
      signedIn(request);
      return json(await call("commands"));
    },
    "GET /api/desktops": async (request) => {
      signedIn(request);
      return json(await call("desktops"));
    },
    "POST /api/desktops/{name}/stop": async (request, params) => desktopAction(request, "desktop_stop", params.name!),
    "POST /api/desktops/{name}/purge": async (request, params) => desktopAction(request, "desktop_purge", params.name!),
    "GET /api/docs": async (request) => {
      signedIn(request);
      return json(await call("docs_list"));
    },
    "GET /api/docs/search": async (request) => {
      signedIn(request);
      const params = query(request);
      const q = (params.get("q") ?? "").trim();
      if (q.length > 500) throw rawJsonError(400, '{"error":"Search query is too long"}');
      const rawLimit = params.get("limit");
      if (rawLimit !== null && (!ASCII_DECIMAL.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50)) {
        throw rawJsonError(400, '{"error":"Invalid search limit"}');
      }
      return json(await call("docs_search", q, rawLimit ? Number(rawLimit) : 30));
    },
    "GET /api/docs/item": async (request) => {
      signedIn(request);
      const params = query(request);
      const id = (params.get("id") ?? "").trim();
      const tab = params.get("tab")?.trim() || null;
      if (!id || id.length > 500 || (tab && tab.length > 200)) {
        throw rawJsonError(400, '{"error":"Invalid document request"}');
      }
      try {
        return json(await call("docs_read", id, tab));
      } catch (error) {
        if (error instanceof PyValueError) throw rawJsonError(404, '{"error":"No document with that id"}');
        throw error;
      }
    },
    "GET /api/docs/asset": async (request) => {
      signedIn(request);
      const params = query(request);
      const id = (params.get("id") ?? "").trim();
      const name = (params.get("name") ?? "").trim();
      const download = params.get("download") === "1";
      if (!id || id.length > 500 || !name || name.length > 120 || name === "." || name === ".." || !SAFE_DOC_ASSET_NAME.test(name)) {
        throw rawJsonError(400, '{"error":"Invalid document asset request"}');
      }
      let asset: unknown;
      try {
        asset = await call("docs_asset", id, name);
      } catch (error) {
        if (error instanceof PyValueError) throw rawJsonError(404, '{"error":"No document asset with that id"}');
        throw error;
      }
      if (!isDict(asset)) throw rawJsonError(404, '{"error":"No document asset with that id"}');
      const filePath = pyStr(pyGet(asset, "path", ""));
      const contentType = pyStr(pyGet(asset, "content_type", "application/octet-stream"));
      const filename = pyStr(pyGet(asset, "filename", name)) || name;
      if (!filePath) throw rawJsonError(404, '{"error":"No document asset with that id"}');
      const plain = Array.from(filename, (c) => (c.codePointAt(0)! >= 32 && c.codePointAt(0)! < 127 && c !== '"' && c !== "\\" ? c : "_")).join("");
      const disposition = download ? "attachment" : "inline";
      return fileResponse(request, filePath, {
        "Content-Type": contentType,
        "Content-Disposition": `${disposition}; filename="${plain}"; filename*=UTF-8''${quoteFilename(filename)}`,
        "Cache-Control": DOC_ASSET_CACHE,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      });
    },
  };
}
