/**
 * The browser sockets the portal keeps open, and the routes that close them, answering as
 * server.py does: signing out (POST /api/logout) and removing a passkey
 * (POST /api/passkeys/{id}/remove) each close the sockets of the logins they end.
 */
import type { Hub, HubClient } from "../hub/api.ts";
import { PyValueError } from "../pyjson.ts";
import { cookies, json, requireLogin, type Handler, type Origin } from "../reply.ts";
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
