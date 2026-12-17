/** Dedicated member handlers. Never expand linked resources. */
import { publicationKey } from "../../../agent/src/state.ts";
import { progressView } from "../../../agent/src/transcript/transcript.ts";
import { ArchivedSession, ArchiveSession, Delivery, OpenSession, PinSession, SessionRow } from "../contracts.ts";
import { DefaultModel, ModelOptionsQuery, ModelSelection, SessionModel } from "../contracts/models.ts";
import { BadRequestError } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import { memberProviderRoutes } from "./providers.ts";
import { readInitialModel, readMessageForm } from "./messages.ts";
import { pageBounds, readTitle } from "./sessions.ts";
import { memberChat } from "./users.ts";

export function memberRoutes(store: Store, origin: Origin, hub: Hub, stateDb: StateDbPool): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const accountOf = (request: Request) => store.account(requireLogin(store, request, cookie)).account_id;

  async function model(request: Request, session?: string, refresh = false) {
    const update = request.method === "POST" && !refresh;
    const current = update
      ? await hub.backend("member_set_model", accountOf(request), session, await readBody(request, ModelSelection))
      : await hub.backend("member_model", accountOf(request), session, refresh);
    if (update && session) await hub.broadcast({ kind: "model.changed", session });
    const schema = session ? SessionModel : DefaultModel;
    return json(schema.parse(current));
  }

  async function send(request: Request, session: string | null) {
    const { text, clientId, modelRaw, files } = await readMessageForm(request);
    if (!text.trim()) throw new BadRequestError("Write something first");
    if (files.length || (session && modelRaw !== null) || /^(?:\/|!model(?:\s|$))/.test(text.trim())) throw httpError(403, "Send text only");
    const sent = await hub.memberSend(accountOf(request), session, text, clientId, readInitialModel(text, modelRaw));
    return json(session ? Delivery.parse(sent) : sent);
  }

  async function edit(request: Request, session: string, key: "archive" | "pin" | "title", value: string | boolean) {
    const id = await hub.backend("member_edit", accountOf(request), session, key, value);
    if (typeof id !== "string") throw httpError(404);
    if (key === "title") hub.titles.set(id, String(value));
    if (key === "archive" && value) hub.unread.delete(id);
    await hub.broadcast({ kind: "sessions.changed" });
    return json({ ok: true });
  }

  return {
    ...memberProviderRoutes(hub, accountOf),
    "GET /api/model": request => model(request),
    "POST /api/model": request => model(request),
    "POST /api/model/refresh": request => model(request, undefined, true),
    "GET /api/model/options": async request => {
      const { provider, model: name } = readQuery(request, ModelOptionsQuery);
      if (!provider || !name) throw httpError(400, "Pick a provider and model");
      return json(await hub.backend("member_model_options", accountOf(request), provider, name));
    },
    "POST /api/sessions/{session}/model": (request, { session }) => model(request, session),
    "GET /api/sessions/{session}/model": (request, { session }) => model(request, session),
    "GET /api/sessions": async request => {
      const accountId = accountOf(request);
      const query = new URL(request.url).searchParams;
      if (query.get("archived") === "only") return json(ArchivedSession.array().parse(await hub.archived(accountId)));
      if (query.get("snoozed") === "only") return json([]);
      const rows = await hub.sessions(accountId);
      return json(SessionRow.array().parse(rows.map(row => ({ ...row, group: null, unread: false }))));
    },
    "GET /api/sessions/{session}": async (request, { session }) => {
      const accountId = accountOf(request);
      const db = await stateDb.sessions();
      const row = await db.getSession(session!);
      if (!row || !memberChat(row, accountId)) throw httpError(404);
      const { before, since } = pageBounds(request);
      const page = await db.threadPage(row, before, since);
      const id = page.moved_to ?? row.id;
      const running = hub.running.has(id);
      const progress = hub.progress.get(id);
      return json(OpenSession.parse({
        ...page, session: id, start: 0, requests: [], gateway: hub.connected, running,
        status: hub.status.get(id) ?? null, queued: hub.queued.get(id) ?? [],
        live: running && progress ? progressView(progress) : undefined,
        published: await db.getKv(publicationKey(row)) === "1",
      }));
    },
    "POST /api/sessions": request => send(request, null),
    "POST /api/sessions/{session}/messages": (request, { session }) => send(request, session!),
    "POST /api/sessions/{session}/stop": async (request, { session }) => {
      await hub.backend("member_inbound", accountOf(request), session, "/stop");
      return json({ ok: true });
    },
    "POST /api/sessions/{session}/archive": async (request, { session }) =>
      edit(request, session!, "archive", (await readBody(request, ArchiveSession)).archived),
    "POST /api/sessions/{session}/pin": async (request, { session }) =>
      edit(request, session!, "pin", (await readBody(request, PinSession)).pinned),
    "POST /api/sessions/{session}/title": async (request, { session }) =>
      edit(request, session!, "title", await readTitle(request)),
  };
}
