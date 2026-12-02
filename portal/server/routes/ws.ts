/**
 * The browser sockets the portal keeps open, and the routes that close them, answering as
 * server.py does: signing out (POST /api/logout) and removing a passkey
 * (POST /api/passkeys/{id}/remove) each close the sockets of the logins they end.
 */
import type { Hub, HubClient } from "../hub/api.ts";
import { handshakeRefusal } from "../hub/link.ts";
import { loads, PyValueError } from "../pyjson.ts";
import { SocketUpgrade, cookies, json, requireLogin, type Handler, type Origin, type SocketPeer } from "../reply.ts";
import { isDict, pyContains, pyGet, pyJson, pyStr, pyTruthy } from "../store/python.ts";
import { SESSION_ID } from "../transcript/transcript.ts";
import type { Store } from "../store/store.ts";
import { equal, unb64url } from "../webauthn.ts";

/** A signed-in browser socket (`_Client`): the login it came in on, and how to close it. */
export type SocketClient = HubClient & {
  readonly token: string;
  readonly credential: Uint8Array;
  revoked: boolean;
  close(code: number, reason: string): Promise<void> | void;
};

/** Every open socket, including ones the hub dropped after a send timeout (`Portal._clients`). */
export class Sockets {
  readonly all = new Set<SocketClient>();
  constructor(private readonly hub: Pick<Hub, "leave">) {}

  /** `_revoke_clients`: mark each matching socket revoked, take it off the hub, then close them all. */
  async revoke(matches: (client: SocketClient) => boolean) {
    const clients = [...this.all].filter(matches);
    for (const client of clients) {
      client.revoked = true;
      this.hub.leave(client);
    }
    await Promise.all(clients.map((client) => client.close(1008, "Login revoked")));
  }
}

export function loginRoutes(store: Store, origin: Origin, sockets: Sockets): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const secure = origin.scheme === "https";
  return {
    // No sign-in needed: signing out always clears the cookie.
    "POST /api/logout": async (request) => {
      const token = cookies(request).get(cookie);
      store.endLogin(token);
      await sockets.revoke((client) => client.token === token);
      const response = json({ ok: true });
      // `del_cookie`: SimpleCookie quotes the empty value and writes the attributes sorted by name.
      response.headers.append("Set-Cookie", `${cookie}=""; expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Max-Age=0; Path=/; SameSite=Strict${secure ? "; Secure" : ""}`);
      return response;
    },
    "POST /api/passkeys/{id}/remove": async (request, params) => {
      const current = requireLogin(store, request, cookie);
      const target = unb64url(params.id!);
      if (equal(target, current)) throw new PyValueError("Sign in with another passkey to remove this one");
      store.removeCredential(target);
      await sockets.revoke((client) => equal(client.credential, target));
      return json({ ok: true });
    },
  };
}

/** The largest frame a browser socket takes (`max_msg_size`): aiohttp closes with 1009 at this size and over. */
export const MAX_SOCKET_MESSAGE = 1024 * 1024;
const OPEN = 1;

/** The hub as the socket uses it (hub/api.ts names). */
export type SocketHub = Pick<Hub, "connected" | "hermesBuild" | "join" | "leave" | "watch" | "look" | "statusFrames" | "sticker">;

/** `_gateway_frame`: whether a gateway is there, and its build when it is. */
const gatewayFrame = (hub: SocketHub) => (hub.connected ? { kind: "hub.connected", hermes: hub.hermesBuild } : { kind: "hub.disconnected" });

/**
 * GET /ws, as `Portal.socket` runs it: signed in (and same origin, the guard's check) before the
 * handshake; then where the gateway and every chat stand, and from then on what the app says it's
 * looking at. A login ended while the socket is open closes it with 1008 on its next message.
 */
export function socketRoutes(store: Store, origin: Origin, hub: SocketHub, sockets: Sockets): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  return {
    "GET /ws": (request) => {
      const credential = requireLogin(store, request, cookie);
      const token = cookies(request).get(cookie) ?? "";
      const refused = handshakeRefusal(request);
      if (refused) return refused;
      let peer: SocketPeer;
      let client: SocketClient | null = null;
      const signedOut = () => client?.revoked || !sameCredential(store.login(token), credential);
      const close = (code: number, reason: string) => {
        if (peer.readyState === OPEN) peer.close(code, reason);
      };
      const send = async (frame: unknown) => client?.sendText(pyJson(frame));
      return new SocketUpgrade({
        async open(opened) {
          peer = opened;
          // The handshake yields: a sign-out may have ended this login meanwhile.
          if (!sameCredential(store.login(token), credential)) return close(1008, "Login revoked");
          client = {
            token, credential, revoked: false,
            async sendText(raw) {
              if (this.revoked) return;
              if (peer.readyState !== OPEN || peer.send(raw) <= 0) throw new Error("the socket closed");
            },
            close,
          };
          sockets.all.add(client);
          hub.join(client);
          try {
            await send(gatewayFrame(hub));
            // Where every chat stands now; a socket that joins mid-turn would otherwise wait for the next change.
            for (const frame of hub.statusFrames()) await send(frame);
            // That's all of them: apps from before the sticker frame drop anything else they hold.
            await send({ kind: "status.synced" });
            await send(hub.sticker());
          } catch {
            peer.terminate();
          }
        },
        message(data) {
          if (!client) return;
          if (Buffer.byteLength(data) >= MAX_SOCKET_MESSAGE) return close(1009, "");
          if (signedOut()) return close(1008, "Login revoked");
          if (typeof data !== "string") return;
          let frame;
          try {
            frame = loads(data, true);
          } catch (error) {
            // A ValueError skips the frame; anything else (RecursionError) ends the handler: the socket drops.
            if (error instanceof PyValueError) return;
            return peer.terminate();
          }
          if (!isDict(frame)) return;
          if (pyContains(frame, "watch")) {
            const raw = pyGet(frame, "watch");
            const session = pyTruthy(raw) ? pyStr(raw) : "";
            // No chat open (the new-chat screen) clears what this socket shows.
            hub.watch(client, SESSION_ID.test(session) ? session : null);
          }
          const looking = pyGet(frame, "looking");
          if (typeof looking === "boolean") hub.look(client, looking);
        },
        closed() {
          if (!client) return;
          sockets.all.delete(client);
          hub.leave(client);
        },
      });
    },
  };
}

const sameCredential = (a: Uint8Array | null, b: Uint8Array) => a !== null && equal(a, b);
