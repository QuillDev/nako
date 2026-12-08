/** Voice settings and cached clip routes. */
import { join } from "node:path";
import type { AgentLink } from "../agent-link.ts";
import { isRecord } from "../errors.ts";
import { fileReply } from "../file-reply.ts";
import { httpError, json, jsonObject, readJson, requireLogin, type Handler, type Origin } from "../reply.ts";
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
    const stored = Array.isArray(listed)
      ? new Set(listed.filter(isRecord).map((row) => row.name))
      : null;
    const withPresence = (row: { secret: string; [key: string]: unknown }) => ({
      ...row,
      has_key: stored === null ? null : stored.has(row.secret),
    });
    return json({ ...saved, providers: saved.providers.map(withPresence), kinds: kinds().map(withPresence) });
  };
  const body = async (request: Request) => jsonObject(await readJson(request));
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
      const data = await body(request);
      voice.setActive(data.active === null || data.active === undefined ? null : String(data.active));
      return settings(request, params);
    },
    "POST /api/voice/speed": async (request, params) => {
      signedIn(request);
      const data = await body(request);
      voice.setSpeed(data.speed ?? 0);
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
