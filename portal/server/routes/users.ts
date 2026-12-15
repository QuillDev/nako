import { publicationKey, type SessionReads, type SessionRow } from "../../../agent/src/state.ts";
import { ChangeRole, ContextQuery, InviteUser, Publication } from "../contracts/identity.ts";
import { ProfilesState } from "../contracts/providers.ts";
import type { Hub } from "../hub/api.ts";
import { cookies, httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import type { Sockets } from "./ws.ts";

export function memberChat(row: SessionRow | null, profile: string) {
  return row?.source === "portal" && row.user_id === "member" && row.profile_name === profile && !!row.chat_id && row.chat_id !== "inbox" && !row.hidden;
}

const publicRoutes = new Set([
  "GET /{path:.*}", "GET /api/me", "POST /api/login/options", "POST /api/register/options",
  "GET /api/mcp/oauth/callback/{name}", "POST /api/logout",
]);
const loginRoutes = new Set(["POST /api/login/finish", "POST /api/register/finish", "GET /api/desktop/session"]);
const sharedRoutes = new Set([
  "GET /ws", "POST /api/desktop/link", "POST /api/me/name", "GET /api/passkeys", "POST /api/passkeys/{id}/remove",
  "POST /api/me/publishing", "GET /api/context", "POST /api/context/{session}",
]);

/** New routes are owner-only. Member chat handlers never use the owner's active profile. */
export function authorizeRoutes(store: Store, cookie: string, db: StateDbPool, sockets: Sockets, routes: Record<string, Handler>, members: Record<string, Handler>) {
  for (const [key, handler] of Object.entries(routes)) {
    if (publicRoutes.has(key)) continue;
    routes[key] = async (request, params) => {
      if (loginRoutes.has(key)) {
        const old = cookies(request).get(cookie);
        const response = await handler(request, params);
        if (old && response.headers.has("Set-Cookie")) {
          store.endLogin(old);
          await sockets.revoke(client => client.token === old);
        }
        return response;
      }
      const account = store.account(requireLogin(store, request, cookie));
      if (account.role === "owner") return handler(request, params);
      const sessions = await db.sessions();
      if (await sessions.getKv(`portal:role:${account.profile}`) !== account.role) throw httpError(403, "Account access changed");
      if (sharedRoutes.has(key)) return handler(request, params);
      if (account.role === "admin" && (key === "GET /api/snapshots" || key === "POST /api/snapshots")) return handler(request, params);
      const member = members[key];
      if (!member) throw httpError(403, "Owner access required");
      if (params.session && !memberChat(await sessions.getSession(params.session), account.profile)) throw httpError(404);
      return member(request, params);
    };
  }
}

export function userRoutes(store: Store, origin: Origin, hub: Hub, db: StateDbPool, sockets: Sockets): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const actor = (request: Request) => store.account(requireLogin(store, request, cookie));
  const disconnect = (profile: string) => sockets.revoke(client => !client.revoked && store.account(client.credential).profile === profile);

  async function users() {
    const served = ProfilesState.parse(await hub.backend("member_profiles"));
    const used = await (await db.portalState()).profilesWithHistory();
    const users = store.accounts();
    const available = served.profiles.filter(profile => profile !== "default" && profile !== served.profile && profile !== store.meta("profile", "default"));
    const profiles = available.filter(profile => !used.has(profile) && !users.some(user => user.profile === profile));
    return { users, profiles, available };
  }

  // Serialize the two stores' updates. A mismatched or missing role denies access until reconciled.
  let pending = Promise.resolve();
  function edit(action: (sessions: SessionReads) => Promise<Response>) {
    const result = pending.then(async () => action(await db.sessions()));
    pending = result.then(() => {}, () => {});
    return result;
  }

  return {
    "GET /api/users": async () => {
      if (!hub.connected) return json({ users: store.accounts(), profiles: [] });
      const { users: accounts, profiles } = await users();
      return json({ users: accounts, profiles });
    },
    "POST /api/users/invite": async request => {
      const { profile, role } = await readBody(request, InviteUser);
      return edit(async sessions => {
        const list = await users();
        const existing = list.users.find(user => user.profile === profile);
        if (!list.available.includes(profile) || (existing ? existing.status === "active" : !list.profiles.includes(profile))) {
          throw httpError(409, "Choose an unused, dedicated profile");
        }
        // Replace any outstanding setup token before yielding. Never grant it the new role.
        const token = store.invite(profile, role);
        await sessions.setKv(`portal:role:${profile}`, role);
        return json({ url: `${origin.origin}/#setup=${token}` });
      });
    },
    "POST /api/users/{profile}/role": async (request, { profile }) => {
      const { role } = await readBody(request, ChangeRole);
      return edit(async sessions => {
        if (!profile || !store.setRole(profile, role)) throw httpError(404);
        await sessions.setKv(`portal:role:${profile}`, role);
        await disconnect(profile);
        return json({ ok: true });
      });
    },
    "POST /api/users/{profile}/revoke": (_request, { profile }) => edit(async sessions => {
      if (!profile || !store.accounts().some(user => user.profile === profile && user.role !== "owner")) throw httpError(404);
      const closing = disconnect(profile);
      store.revokeAccount(profile);
      await sessions.setKv(`portal:role:${profile}`, "revoked");
      await closing;
      return json({ ok: true });
    }),
    "POST /api/me/publishing": async request => {
      const body = await readBody(request, Publication);
      const { profile } = actor(request);
      await (await db.sessions()).setKv(`portal:publish-default:${profile}`, body.published ? "1" : "0");
      return json(body);
    },
    "GET /api/context": async request => {
      const { q, before } = readQuery(request, ContextQuery);
      const { role, profile } = actor(request);
      return json(await (await db.portalState()).contextChats(role === "user" ? profile : null, q?.trim() ?? "", before));
    },
    "POST /api/context/{session}": async (request, params) => {
      const body = await readBody(request, Publication);
      const sessions = await db.sessions();
      const row = await sessions.getSession(params.session!);
      const { profile, role } = actor(request);
      if (!row || row.source !== "portal" || !row.chat_id || row.chat_id === "inbox" || row.hidden
        || (role === "user" && !memberChat(row, profile))) throw httpError(404);
      await sessions.setKv(publicationKey(row), body.published ? "1" : "0");
      return json(body);
    },
  };
}
