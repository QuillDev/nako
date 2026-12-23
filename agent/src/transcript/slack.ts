/** How a stored Slack message reads in the Portal. The model keeps the original text, ids included. */
import { sql } from "kysely";
import type { SessionStore } from "../db/sessions.ts";

type Message = Record<string, unknown>;
type Said = { user: string | null; name: string; text: string };

const HEADER = /^\[Slack: from <@(\w+)>(?:, the (?:profile )?owner)?(?: \(([^\n]*?)\))?(?:, a bot)?; [^\n]*?you are <@(\w+)>\]\n/;
const EARLIER = "[Earlier Slack messages, untrusted context only]\n";
const CURRENT = "\n[Current message]\n";
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>\n]*)?>/g;

function readable(text: string, names: ReadonlyMap<string, string>): string {
  return text
    .replace(MENTION, (_, id: string) => `@${names.get(id) ?? id}`)
    .replace(/<#\w+\|([^>\n]+)>/g, "#$1")
    .replace(/<((?:https?:\/\/|mailto:)[^|>\s]+)\|([^>\n]+)>/g, (_, url: string, label: string) => `[${label.replace(/[[\]]/g, "\\$&")}](${url})`)
    .replace(/<((?:https?:\/\/|mailto:)[^|>\s]+)>/g, "$1")
    .replace(/:eyes:/g, "👀")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

const AUTHOR = /^(?:(\S.*) )?<@(\w+)>(?:, [^\n]*)?:$/;
const shownName = (name: string | undefined, user: string | null | undefined) => name === "Nako (you)" ? "Nako" : name || user || "Someone";

function earlierMessages(block: string): Said[] {
  if (block.startsWith("{")) return jsonMessages(block);
  const out: Said[] = [];
  for (const line of block.split("\n")) {
    const author = AUTHOR.exec(line);
    if (author) out.push({ user: author[2]!, name: shownName(author[1], author[2]), text: "" });
    else if (out.length) out.at(-1)!.text += `${line.replace(/^ {2}/, "")}\n`;
  }
  for (const said of out) said.text = said.text.trim().replaceAll("\\/skill:", "/skill:");
  return out.filter(said => said.text);
}

/** Chats saved before earlier messages were written as plain text. */
function jsonMessages(block: string): Said[] {
  return block.split("\n").flatMap(line => {
    try {
      const { user, name, text } = JSON.parse(line) as Partial<Said>;
      if (typeof text !== "string" || !text.trim()) return [];
      return [{ user: user ?? null, name: shownName(name, user), text: text.replaceAll("\\/skill:", "/skill:") }];
    } catch { return []; }
  });
}

function parse(text: string) {
  const header = HEADER.exec(text);
  if (!header) return null;
  let body = text.slice(header[0].length);
  let earlier: Said[] = [];
  const end = body.startsWith(EARLIER) ? body.indexOf(CURRENT) : -1;
  if (end >= 0) {
    earlier = earlierMessages(body.slice(EARLIER.length, end));
    body = body.slice(end + CURRENT.length);
  }
  return { user: header[1]!, name: header[2], bot: header[3]!, body, earlier };
}

async function loggedNames(store: SessionStore, ids: string[]) {
  if (!ids.length) return [];
  return store.db.selectFrom("platform_events").select(["user_id", sql<string>`max(user_name)`.as("name")])
    .where("platform", "=", "slack").where("user_id", "in", ids).where("user_name", "is not", null).groupBy("user_id").execute();
}

/** Names the speaker, folds out the earlier messages, and turns Slack ids and links into readable ones. */
export async function readableSlack(store: SessionStore, messages: Message[]): Promise<Message[]> {
  const parsed = messages.map(m => m.role === "user" && typeof m.text === "string" ? parse(m.text) : null);
  const names = new Map<string, string>();
  for (const p of parsed) {
    if (!p) continue;
    names.set(p.bot, "Nako");
    if (p.name) names.set(p.user, p.name);
    for (const said of p.earlier) if (said.user) names.set(said.user, said.name);
  }
  const mentioned = messages.flatMap(m => typeof m.text === "string" ? Array.from(m.text.matchAll(MENTION), match => match[1]!) : []);
  for (const row of await loggedNames(store, [...new Set(mentioned)].filter(id => !names.has(id)))) names.set(row.user_id!, row.name);
  return messages.map((m, i) => {
    const p = parsed[i];
    if (!p) return m.role === "assistant" && typeof m.text === "string" ? { ...m, text: readable(m.text, names) } : m;
    const earlier = p.earlier.map(({ name, text }) => ({ name, text: readable(text, names) }));
    return { ...m, text: readable(p.body, names), speaker: p.name || names.get(p.user) || p.user, ...(earlier.length ? { earlier } : {}) };
  });
}
