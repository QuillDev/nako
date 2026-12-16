import { publicationKey, type SessionReads, type SessionRow } from "../../../agent/src/state.ts";
import { ChangeRole, ContextQuery, InviteUser, Publication } from "../contracts/identity.ts";
import { cookies, httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import type { Sockets } from "./ws.ts";

export function ownerChat(row: SessionRow | null): row is SessionRow {
  return row?.source === "portal" && row.account_id === "default" && row.user_id !== "member";
}

export function memberChat(row: SessionRow | null, accountId: string) {
  return row?.source === "portal" && row.user_id === "member" && !!accountId && accountId !== "default" && row.account_id === accountId && !!row.chat_id && row.chat_id !== "inbox" && !row.hidden;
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

/** New routes are owner-only. Members use dedicated handlers for their own chats. */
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
      if (await sessions.getKv(`portal:role:${account.account_id}`) !== account.role) throw httpError(403, "Account access changed");
      if (sharedRoutes.has(key)) return handler(request, params);
      if (account.role === "admin" && (key === "GET /api/snapshots" || key === "POST /api/snapshots")) return handler(request, params);
      const member = members[key];
      if (!member) throw httpError(403, "Owner access required");
      if (params.session && !memberChat(await sessions.getSession(params.session), account.account_id)) throw httpError(404);
      return member(request, params);
    };
  }
}

export function userRoutes(store: Store, origin: Origin, db: StateDbPool, sockets: Sockets): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const actor = (request: Request) => store.account(requireLogin(store, request, cookie));
  const disconnect = (accountId: string) => sockets.revoke(client => !client.revoked && store.account(client.credential).account_id === accountId);

  // Serialize the two stores' updates. A mismatched or missing role denies access until reconciled.
  let pending = Promise.resolve();
  function edit(action: (sessions: SessionReads) => Promise<Response>) {
    const result = pending.then(async () => action(await db.sessions()));
    pending = result.then(() => {}, () => {});
    return result;
  }

  return {
    "GET /api/users": () => json({ users: store.accounts() }),
    "POST /api/users/invite": async request => {
      const { name, role, account_id } = await readBody(request, InviteUser);
      return edit(async sessions => {
        const { accountId, token, label } = store.invite(name, role, account_id);
        await sessions.setKv(`portal:name:${accountId}`, label);
        await sessions.setKv(`portal:role:${accountId}`, role);
        return json({ url: `${origin.origin}/#setup=${token}` });
      });
    },
    "POST /api/users/{account_id}/role": async (request, { account_id: accountId }) => {
      const { role } = await readBody(request, ChangeRole);
      return edit(async sessions => {
        if (!accountId || !store.setRole(accountId, role)) throw httpError(404);
        await sessions.setKv(`portal:role:${accountId}`, role);
        await disconnect(accountId);
        return json({ ok: true });
      });
    },
    "POST /api/users/{account_id}/revoke": (_request, { account_id: accountId }) => edit(async sessions => {
      if (!accountId || !store.accounts().some(user => user.account_id === accountId && user.role !== "owner")) throw httpError(404);
      const closing = disconnect(accountId);
      store.revokeAccount(accountId);
      await sessions.setKv(`portal:role:${accountId}`, "revoked");
      await closing;
      return json({ ok: true });
    }),
    "POST /api/me/publishing": async request => {
      const body = await readBody(request, Publication);
      const { account_id: accountId } = actor(request);
      await (await db.sessions()).setKv(`portal:publish-default:${accountId}`, body.published ? "1" : "0");
      return json(body);
    },
    "GET /api/context": async request => {
      const { q, before } = readQuery(request, ContextQuery);
      const { role, account_id } = actor(request);
      const names = new Map(store.accounts().map(user => [user.account_id, user.name || "Owner"]));
      const search = q?.trim() ?? "";
      const matching = search ? [...names].filter(([, name]) => name.toLowerCase().includes(search.toLowerCase())).map(([id]) => id) : [];
      const rows = await (await db.portalState()).contextChats(role === "user" ? account_id : null, search, before, matching);
      return json(rows.map(({ account_id, ...row }) => ({ ...row, name: names.get(account_id) ?? "Member" })));
    },
    "POST /api/context/{session}": async (request, params) => {
      const body = await readBody(request, Publication);
      const sessions = await db.sessions();
      const row = await sessions.getSession(params.session!);
      const { account_id: accountId, role } = actor(request);
      if (!row?.chat_id || row.chat_id === "inbox" || row.chat_id.startsWith("legacy-inbox-") || row.hidden) throw httpError(404);
      if (!memberChat(row, row.account_id) && !ownerChat(row)) throw httpError(404);
      if (role === "user" && row.account_id !== accountId) throw httpError(404);
      await sessions.setKv(publicationKey(row), body.published ? "1" : "0");
      return json(body);
    },
  };
}
