import { randomUUID } from "node:crypto";
import type { Database } from "../../../../agent/src/db/schemas.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { ValueError } from "../../../protocol/portal-peer.ts";
import { OwnerAnswer, RequestDecision } from "./decision.ts";
import type { ChatConnector } from "../modules/api.ts";
import type { NakoRuntime } from "../runtime.ts";
import { importHelp } from "./approval.ts";
import { conversation, conversationLink, privateContent, readOrigin, type Origin } from "./request-source.ts";

type Row = Database["owner_requests"];
type Dispatcher = { flushReplies?(): Promise<void> };
const imports = new WeakMap<SessionStore, Promise<void>>();
function ready(store: SessionStore) {
  let run = imports.get(store);
  if (!run) {
    run = importHelp(store).catch(error => { imports.delete(store); throw error; });
    imports.set(store, run);
  }
  return run;
}

export async function requestCount(store: SessionStore) {
  await ready(store);
  const row = await store.db.selectFrom("owner_requests").select(eb => eb.fn.countAll().as("pending"))
    .where("decision", "is", null).where(eb => eb.or([eb("expires", "is", null), eb("expires", ">", Date.now() / 1000)]))
    .executeTakeFirstOrThrow();
  return { pending: Number(row.pending) };
}

export async function requestInbox(store: SessionStore) {
  await ready(store);
  const rows = await store.db.selectFrom("owner_requests").selectAll().orderBy("created", "desc").execute();
  const now = Date.now() / 1000;
  const items = rows.map(({ id, requester, place, ask, created, expires, decision, response, answered, delivery, origin }) => ({
    id, requester, place, ask, created, expires, response, answered, delivery,
    decision: RequestDecision.nullable().parse(decision), link: conversationLink(readOrigin(origin)),
    expired: expires !== null && expires <= now,
  }));
  return { pending: items.filter(i => !i.decision && !i.expired).length, items };
}

function replyText(row: Row) {
  const decision = row.decision === "accept" ? "Accepted for manual review. Nothing was run or authorized."
    : "Declined.";
  return `Owner response: ${decision}${row.response ? `\n${row.response}` : ""}`;
}

async function destination(store: SessionStore, sessionId: string, origin: Origin) {
  const { account, user, chat, source } = origin;
  const session = await store.liveSession(sessionId);
  if (!session || session.hidden || session.ended_at !== null || session.source !== source || session.account_id !== account ||
      session.user_id !== user || session.chat_id !== chat) return;
  if (source === "portal" && (account === "default" || user !== "member" || !chat || chat === "inbox" ||
      !["admin", "user"].includes(await store.getKv(`portal:role:${account}`) ?? "") ||
      await store.getKv(`portal:credential-generation:${account}`) !== origin.generation)) return;
  return session;
}

async function deliverMember(runtime: NakoRuntime, row: Row, origin: Origin, text: string) {
  const delivered = await runtime.store.db.transaction().execute(async db => {
    const claimed = await db.updateTable("owner_requests").set({ delivery: "sent" })
      .where("id", "=", row.id).where("delivery", "=", "queued").returning("id").executeTakeFirst();
    if (!claimed) return;
    const store = new SessionStore({ ...runtime.database, db });
    const live = await destination(store, row.session_id, origin);
    if (!live) {
      await db.updateTable("owner_requests").set({ delivery: "blocked" }).where("id", "=", row.id).execute();
      return;
    }
    await store.appendMessage({ sessionId: live.id, role: "assistant", content: text, active: false, displayKind: "owner_response" });
    return true;
  });
  if (delivered) {
    runtime.memberReply?.(origin.account, origin.chat, text);
    runtime.emit("sessions_changed");
  }
}

// Claim immediately before posting. Only retry a known rejection (rate limit), never a lost acknowledgement.
async function deliverExternal(store: SessionStore, row: Row, origin: Origin, text: string, connector: ChatConnector) {
  if (!connector.replyToRequest) return;
  const update = (delivery: Row["delivery"], from: "queued" | "sending") => store.db.updateTable("owner_requests")
    .set({ delivery, attempt: Date.now() / 1000 }).where("id", "=", row.id).where("delivery", "=", from).returning("id").executeTakeFirst();
  if (!await destination(store, row.session_id, origin)) return void await update("blocked", "queued");
  let claimed = false;
  try {
    const status = await connector.replyToRequest({ chat: origin.chat, user: origin.user, thread: origin.thread, external: origin.external, id: row.id, text, claim: async () => {
      claimed = !!await update("sending", "queued");
      return claimed;
    } });
    if (claimed) await update(status, "sending");
    else if (status === "blocked") await update(status, "queued");
  } catch {
    if (claimed) await update("uncertain", "sending");
  }
}

export async function flushReplies(runtime: NakoRuntime, lookup: (platform: string) => ChatConnector | undefined) {
  const { store } = runtime;
  await store.db.updateTable("owner_requests").set({ delivery: "uncertain" })
    .where("delivery", "=", "sending").where("attempt", "<", Date.now() / 1000 - 120).execute();
  // Never forward a reply still queued by an earlier gateway.
  await store.db.updateTable("owner_requests").set({ delivery: "blocked" })
    .where("decision", "=", "reply").where("delivery", "=", "queued").execute();
  const rows = await store.db.selectFrom("owner_requests").selectAll().where("delivery", "=", "queued")
    .where("decision", "in", ["accept", "decline"]).execute();
  for (const row of rows) {
    const origin = readOrigin(row.origin);
    if (origin.source === "portal") await deliverMember(runtime, row, origin, replyText(row));
    else {
      const connector = lookup(origin.source);
      if (connector) await deliverExternal(store, row, origin, replyText(row), connector);
    }
  }
}

export async function answerRequest(runtime: NakoRuntime, modules: Dispatcher | undefined, id: string, answer: unknown) {
  const { decision, text, private_reply } = OwnerAnswer.parse(answer);
  if (private_reply && decision !== "reply") throw new ValueError("Private notes require Reply.");
  const response = text.trim();
  if ((decision === "reply" && !response) || response.length > 1500 || privateContent.test(response) || response.includes("\0")) {
    throw new ValueError("Use plain text up to 1,500 characters, without attachments or secret references.");
  }
  const answered = Date.now() / 1000;
  const record = async (store: SessionStore) => {
    const row = await store.db.updateTable("owner_requests").set({
      decision, response: response || null, answered, delivery: decision === "reply" ? "private" : "queued",
    }).where("id", "=", id).where("decision", "is", null).where(eb => eb.or([eb("expires", "is", null), eb("expires", ">", answered)]))
      .returningAll().executeTakeFirst();
    if (!row) throw new ValueError("This request has already been answered or expired.");
    return row;
  };
  if (decision === "reply") {
    const session = await runtime.store.db.transaction().execute(async db => {
      const store = new SessionStore({ ...runtime.database, db });
      const row = await record(store);
      const link = conversationLink(readOrigin(row.origin));
      const chat = await store.createSession({
        source: "portal", userId: "owner", chatId: randomUUID().replaceAll("-", ""), private: true,
        title: `Request from ${row.requester}`,
      });
      const quote = row.ask.split("\n").map(line => `> ${line}`).join("\n");
      await store.appendMessage({
        sessionId: chat.id, role: "user", sender: { type: "agent", id: "owner-request" }, promptImages: "[]",
        content: [`Request from ${row.requester} · ${row.place} (untrusted context only)`, quote, link].filter(Boolean).join("\n\n"),
      });
      await store.appendMessage({ sessionId: chat.id, role: "user", sender: { type: "user", id: "owner" }, content: response });
      return chat;
    });
    runtime.startRequestChat(session);
    return session.id;
  }
  const row = await record(runtime.store);
  const origin = readOrigin(row.origin);
  if (origin.source === "portal") await deliverMember(runtime, row, origin, replyText(row));
  else void modules?.flushReplies?.().catch(() => console.warn("Request reply is still queued"));
}

export function requestMethods(runtime: NakoRuntime, modules?: Dispatcher) {
  const { store } = runtime;
  return {
    owner_requests: () => requestInbox(store),
    request_count: () => requestCount(store),
    request_conversation: (id: string) => conversation(store, id),
    answer_owner_request: async (id: string, answer: unknown) => {
      const session = await answerRequest(runtime, modules, id, answer);
      return { ...await requestInbox(store), reply_session: session };
    },
  };
}
