/** What the real Slack and Discord would turn down, for the fakes in this folder. */
// What each Slack method can't do without. Slack ignores a JSON body on the ones in FORM.
const NEEDS: Record<string, string[]> = { "auth.test": [], "apps.connections.open": [], "users.info": ["user"], "conversations.open": ["users"], "conversations.info": ["channel"], "conversations.members": ["channel"], "conversations.history": ["channel"],
  "conversations.replies": ["channel", "ts"], "chat.postMessage": ["channel"], "chat.update": ["channel", "ts"], "chat.delete": ["channel", "ts"], "reactions.add": ["channel", "timestamp", "name"], "reactions.remove": ["channel", "timestamp", "name"] };
const FORM = ["users.info", "conversations.info", "conversations.members", "conversations.history", "conversations.replies"], TS = /^\d{1,12}\.\d{1,6}$/;
const SHAPES: Record<string, RegExp> = { channel: /^[CDG][A-Z0-9]+$/, user: /^[UW][A-Z0-9]+$/, users: /^[UW][A-Z0-9]+$/, limit: /^[1-9]\d{0,2}$/, name: /^[a-z0-9_+-]+$/, ts: TS, thread_ts: TS, timestamp: TS, latest: TS, oldest: TS };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Slack's error for a call it would turn down. */
export const slackFault = (method: string, form: boolean, body: any) => {
  if (!NEEDS[method]) return "unknown_method";
  if (FORM.includes(method) && !form) return "invalid_arguments";
  for (const k of [...NEEDS[method], ...Object.keys(SHAPES).filter(k => k in body)]) if (!SHAPES[k]!.test(String(body[k] ?? ""))) return k === "channel" && body[k] ? "channel_not_found" : "invalid_arguments";
  if ("client_msg_id" in body && !UUID.test(String(body.client_msg_id))) return "invalid_arguments";
  return ["chat.postMessage", "chat.update"].includes(method) && !body.text && !body.blocks ? "no_text" : "";
};
/** Discord's status for a message it would turn down, or 0. */
export const discordFault = (kind: string, body: any) => {
  const under = body.message_reference ? String(body.message_reference.message_id) : "1";
  if (!kind.startsWith("application/json") || typeof body.content !== "string" || !body.content || body.content.length > 2000 || !/^\d+$/.test(under)) return 400;
  return "nonce" in body && (!body.nonce || String(body.nonce).length > 25) ? 400 : 0;
};
