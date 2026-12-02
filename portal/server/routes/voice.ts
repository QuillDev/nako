/** Cached voice audio lives alongside the portal store; reading it never calls the agent. */
import { join } from "node:path";
import { fileReply } from "../file-reply.ts";
import { httpError, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { ClipMissing, Voice } from "../voice/voice.ts";

export function voiceRoutes(store: Store, origin: Origin, data: string): Record<string, Handler> {
  const voice = new Voice(store, join(data, "voice"));
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  return {
    "GET /api/voice/clips/{clip}": (request, { clip }) => {
      requireLogin(store, request, cookie);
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
