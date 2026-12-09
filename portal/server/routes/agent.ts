/** Agent-backed reads and controls that do not hold hub state: profiles, usage, timings, gateway logs, docs, desktops. */
import type { AgentCall } from "../agent-link.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { HttpError, httpError, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { fileResponse } from "./static.ts";

const MAX_SAFE = 2 ** 53;
const ASCII_DECIMAL = /^[0-9]+$/;
const SAFE_DOC_ASSET_NAME = /^[A-Za-z0-9._-]+$/;
const DOC_ASSET_CACHE = "private, max-age=86400";

const quoteFilename = (name: string) =>
  Array.from(Buffer.from(name, "utf8"), (b) =>
    /[A-Za-z0-9_.\-~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");

function parseCursor(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : -1;
}

export function agentRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const query = (request: Request) => new URL(request.url).searchParams;

  async function timings(method: string, ...args: unknown[]) {
    try {
      return await call(method, ...args);
    } catch (error) {
      if (error instanceof BadRequestError) throw httpError(404, "This Nako records no turn timing");
      throw error;
    }
  }

  async function desktopAction(request: Request, method: "desktop_open" | "desktop_stop" | "desktop_purge", name: string) {
    signedIn(request);
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw httpError(400, "Invalid desktop name");
    return json(await call(method, name));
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
      const provider = isRecord(body) ? body.provider : null;
      if (!isRecord(body) || typeof provider !== "string" || !provider.trim()) throw httpError(400, "Pick a provider");
      const account = typeof body.account === "string" ? body.account : "";
      const force = body.force ?? false;
      if (typeof force !== "boolean") throw httpError(400, "Reset confirmation must be true or false");
      const grant = typeof body.grant === "string" ? body.grant : "";
      const args = grant ? [provider.trim(), account, force, grant] : [provider.trim(), account, force];
      const result = await call("use_reset", ...args);
      if (result === null || result === undefined) throw httpError(404, "usage resets are not supported");
      if (!isRecord(result)) throw new TypeError("use_reset answered something other than an object");
      const message = typeof result.message === "string" ? result.message : "";
      if (!result.redeemed) throw httpError(400, message || "Could not redeem reset");
      const providers = await call("usage");
      return json({ message, providers: providers ?? [] });
    },
    "GET /api/errors": async (request) => {
      signedIn(request);
      const params = query(request);
      const raw = params.get("before");
      if (raw !== null && (!ASCII_DECIMAL.test(raw) || raw.length > 16 || !(Number(raw) > 0 && Number(raw) < MAX_SAFE))) {
        throw httpError(400, "Invalid error cursor");
      }
      const before = raw ? Number(raw) : null;
      const shell = params.get("shell") !== "0";
      return json(await (shell ? call("agent_errors", before) : call("agent_errors", before, false)));
    },
    "GET /api/timings": async (request) => {
      signedIn(request);
      const params = query(request);
      const session = params.get("session") || null;
      const before = parseCursor(params.get("before"));
      if ((session && Array.from(session).length > 200) || (before !== null && !(before > 0 && before < MAX_SAFE))) {
        throw httpError(400, "Invalid timings request");
      }
      return json(await timings("turn_timings", session, before));
    },
    "GET /api/timings/{turn}": async (request, params) => {
      signedIn(request);
      const raw = params.turn!;
      if (!ASCII_DECIMAL.test(raw) || raw.length > 16) throw httpError(400, "Invalid turn");
      const turn = await timings("turn_timeline", Number(raw));
      if (turn === null || turn === undefined) throw httpError(404, "No timing saved for that turn");
      return json(turn);
    },
    "GET /api/gateway/log": async (request) => {
      signedIn(request);
      const params = query(request);
      const filters: Record<string, unknown> = {};
      for (const name of ["platform", "channel", "user", "kind", "text"]) {
        const values = params.getAll(name).filter(Boolean);
        if (values.length === 0) continue;
        if (values.some((value) => value.length > 200) || values.length > 100) throw httpError(400, "Invalid gateway log request");
        filters[name] = name === "platform" || name === "user" ? values : values[0];
      }
      if (params.get("to") === "nako") filters.to = true;
      const before = parseCursor(params.get("before"));
      if (before !== null && !(before > 0 && before < MAX_SAFE)) throw httpError(400, "Invalid gateway log request");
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
        throw httpError(400, "Invalid message request");
      }
      try {
        return json(await call("gateway_message", platform, channel, message));
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No message with that id");
        throw error;
      }
    },
    "GET /api/gateway/context": async (request) => {
      signedIn(request);
      const params = query(request);
      const platform = params.get("platform") || "", channel = params.get("channel") || "", message = params.get("message") || "";
      const dir = params.get("dir") || "around";
      if (!/^[a-z]{1,20}$/.test(platform) || !channel || channel.length > 200 || !message || message.length > 200 || !/^(around|older|newer)$/.test(dir)) {
        throw httpError(400, "Invalid context request");
      }
      try {
        return json(await call("gateway_context", platform, channel, message, dir));
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No message with that id");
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
    "POST /api/desktops": async (request) => {
      signedIn(request);
      const body = await readJson(request);
      const name = isRecord(body) && typeof body.name === "string" ? body.name.trim() : "";
      if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw httpError(400, "Invalid desktop name");
      return json(await call("desktop_open", name, true));
    },
    "POST /api/desktops/{name}/start": async (request, params) => desktopAction(request, "desktop_open", params.name!),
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
      if (q.length > 500) throw httpError(400, "Search query is too long");
      const rawLimit = params.get("limit");
      if (rawLimit !== null && (!ASCII_DECIMAL.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50)) {
        throw httpError(400, "Invalid search limit");
      }
      return json(await call("docs_search", q, rawLimit ? Number(rawLimit) : 30));
    },
    "GET /api/docs/item": async (request) => {
      signedIn(request);
      const params = query(request);
      const id = (params.get("id") ?? "").trim();
      const tab = params.get("tab")?.trim() || null;
      if (!id || id.length > 500 || (tab && tab.length > 200)) {
        throw httpError(400, "Invalid document request");
      }
      try {
        return json(await call("docs_read", id, tab));
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No document with that id");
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
        throw httpError(400, "Invalid document asset request");
      }
      let asset: unknown;
      try {
        asset = await call("docs_asset", id, name);
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No document asset with that id");
        throw error;
      }
      if (!isRecord(asset)) throw httpError(404, "No document asset with that id");
      const filePath = typeof asset.path === "string" ? asset.path : "";
      const contentType = typeof asset.content_type === "string" && asset.content_type ? asset.content_type : "application/octet-stream";
      const filename = typeof asset.filename === "string" && asset.filename ? asset.filename : name;
      if (!filePath) throw httpError(404, "No document asset with that id");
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
