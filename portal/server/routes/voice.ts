/** Cached voice audio lives alongside the portal store; reading it never calls the agent. */
import { join } from "node:path";
import type { AgentLink } from "../agent-link.ts";
import { fileReply } from "../file-reply.ts";
import { isDict } from "../pyjson.ts";
import { httpError, json, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
import { pyGet, pyItem, pyIter, pyStr, pyTruthy } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { ClipMissing, kinds, Voice } from "../voice/voice.ts";

export function voiceRoutes(store: Store, origin: Origin, data: string, link: Pick<AgentLink, "call" | "online">): Record<string, Handler> {
  const voice = new Voice(store, join(data, "voice"));
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const settings: Handler = async (request) => {
    signedIn(request);
    const saved = voice.settings();
    const listed = link.online ? await link.call("secrets") : null;
    const stored = listed === null ? null : new Set(pyIter(listed).map((row) => pyItem(row, "name")));
    const withPresence = (row: unknown) => {
      if (!isDict(row)) throw new TypeError("provider is not an object");
      const fields = new Map(row instanceof Map ? row : Object.entries(row));
      fields.set("has_key", stored === null ? null : stored.has(pyItem(row, "secret")));
      return fields;
    };
    return json({ ...saved, providers: saved.providers.map(withPresence), kinds: kinds().map(withPresence) });
  };
  const body = async (request: Request) => {
    const value = await readJson(request, true);
    if (!isDict(value)) throw new TypeError("body is not an object");
    return value;
  };
  return {
    "GET /api/voice": settings,
    "POST /api/voice/providers": async (request, params) => {
      signedIn(request);
      voice.putProvider(await body(request));
      return settings(request, params);
    },
    "POST /api/voice/providers/{provider}/remove": (request, params) => {
      signedIn(request);
      voice.removeProvider(params.provider!);
      return settings(request, params);
    },
    "POST /api/voice/active": async (request, params) => {
      signedIn(request);
      const active = pyGet(await body(request), "active", null);
      voice.setActive(active === null ? null : pyStr(active));
      return settings(request, params);
    },
    "POST /api/voice/speed": async (request, params) => {
      signedIn(request);
      const speed = pyGet(await body(request), "speed", null);
      voice.setSpeed(pyTruthy(speed) ? speed : 0);
      return settings(request, params);
    },
    "GET /api/voice/clips/{clip}": (request, { clip }) => {
      signedIn(request);
      let path;
      try {
        path = voice.clipPath(clip!);
      } catch (error) {
        if (error instanceof ClipMissing) throw httpError(404, "No such clip");
        throw error;
      }
      return fileReply(request, path, new Headers({ "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=31536000, immutable" }));
    },
  };
}
