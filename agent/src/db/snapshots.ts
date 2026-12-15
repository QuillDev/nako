/** Published copies are independent of the source cache. Only an explicit unpublish removes one. */
import { sql, type RawBuilder } from "kysely";
import { getProfileHome, listProfiles, loadProfileEnv } from "../config/index.ts";
import { resolveDocStoreRoot, withDocIndex } from "../docs/index-reader.ts";
import { copyReplyText } from "../transcript/media.ts";
import type { AppDatabase } from "./database.ts";
import { SessionStore } from "./sessions.ts";

const PREFIX = "portal:shared-item:";
const MAX_BYTES = 200 * 1024;
const LIMIT = 50;

type Item = { source: "doc" | "slack"; profile: string; channel: string; id: string };
type Match = Item & { title: string };
type Copy = { title: string; text: string };

function keyOf({ source, profile, channel, id }: Item) {
  return PREFIX + JSON.stringify([source, profile, channel, id]);
}

function docRoot(home: string, profile: string) {
  const dir = getProfileHome(profile, home);
  return resolveDocStoreRoot(dir, { ...process.env, ...loadProfileEnv(dir) });
}

function docs(home: string, profile: string, query: string): Match[] {
  return withDocIndex(docRoot(home, profile), db => db.query<{ id: string; title: string }, [string, string, number]>(`
    SELECT DISTINCT d.doc_id AS id, d.name AS title FROM docs d JOIN chunks c ON c.doc_id = d.doc_id
    WHERE d.trashed = 0 AND (instr(lower(d.name), lower(?)) OR instr(lower(c.content), lower(?)))
    ORDER BY title LIMIT ?
  `).all(query, query, LIMIT).map(({ id, title }) => ({ source: "doc" as const, profile, channel: "", id, title }))) ?? [];
}

function documentCopy(home: string, item: Item): Copy | null {
  if (item.channel !== "") return null;
  return withDocIndex(docRoot(home, item.profile), db => {
    const rows = db.query<{ name: string; content: string }, [string]>(`
      SELECT d.name, c.content FROM docs d JOIN chunks c ON c.doc_id = d.doc_id
      WHERE d.doc_id = ? AND d.trashed = 0 ORDER BY c.chunk_index
    `).iterate(item.id);
    let title = "", text = "";
    for (const row of rows) {
      title = row.name;
      text += (text ? "\n" : "") + row.content;
      if (text.length > MAX_BYTES) return { title, text };
    }
    const content = copyReplyText(text);
    return content ? { title, text: content } : null;
  });
}

// Edits and deletes may have no thread id. Resolve them by message before selecting a thread.
function slack(profiles: string[], filter: RawBuilder<unknown>, postgres: boolean) {
  // A group DM can have a channel-like ID. Only share confirmed channels, never
  // ambiguous imports or conversations with DM history, even for untyped replies.
  const type = postgres ? sql`raw::json ->> 'channel_type'` : sql`json_extract(raw, '$.channel_type')`;
  return sql`WITH channels AS (
    SELECT profile, channel FROM platform_events
    WHERE platform = 'slack' AND profile IN (${sql.join(profiles)}) AND kind = 'message'
      AND raw IS NOT NULL AND channel NOT LIKE 'D%'
    GROUP BY profile, channel
    HAVING count(*) FILTER (WHERE ${type} IN ('channel', 'group')) > 0
       AND count(*) FILTER (WHERE ${type} IN ('im', 'mpim')) = 0
  ), visible AS (
    SELECT m.profile, m.channel, m.message_id, coalesce(nullif(m.thread_id, ''), m.message_id) AS thread, t.text, m.at
    FROM platform_events t JOIN channels c ON c.profile = t.profile AND c.channel = t.channel
    JOIN platform_events m ON m.id = (
      SELECT max(o.id) FROM platform_events o WHERE o.platform = 'slack' AND o.channel = t.channel
        AND o.message_id = t.message_id AND o.profile = t.profile AND o.kind IN ('message','sent')
    )
    WHERE t.platform = 'slack' AND t.channel <> '' AND t.message_id <> ''
      AND t.kind IN ('message','sent','edited') AND t.text <> '' AND ${filter}
      AND t.id = (
        SELECT e.id FROM platform_events e WHERE e.platform = 'slack' AND e.channel = t.channel
          AND e.message_id = t.message_id AND e.profile = t.profile AND e.kind IN ('message','sent','edited','deleted')
        ORDER BY (e.kind = 'deleted') DESC, (e.kind = 'edited') DESC, e.id DESC LIMIT 1
      )
  )`;
}

function headline(text: string) {
  return Array.from(text.split("\n", 1)[0]!).slice(0, 120).join("");
}

export class SnapshotStore {
  readonly #store: SessionStore;

  constructor(appDb: AppDatabase) {
    this.#store = new SessionStore(appDb);
  }

  async list(home: string, query: string) {
    const shared = await this.#store.kvWithPrefix(PREFIX);
    if (!query) return shared.map(({ key, value }) => {
      const [source, profile, channel, id] = JSON.parse(key.slice(PREFIX.length)) as [Item["source"], string, string, string];
      const { title } = JSON.parse(value) as Copy;
      return { source, profile, channel, id, title, published: true };
    });
    const profiles = listProfiles(home);
    const matches = profiles.flatMap(profile => docs(home, profile, query));
    const pattern = `%${query.replace(/[!%_]/g, "!$&")}%`;
    const contains = this.#store.kind === "postgres" ? sql`t.text ILIKE ${pattern} ESCAPE '!'` : sql`t.text LIKE ${pattern} ESCAPE '!'`;
    const { rows } = await sql<{ profile: string; channel: string; id: string; text: string }>`
      ${slack(profiles, contains, this.#store.kind === "postgres")}
      SELECT profile, channel, thread AS id, text FROM (
        SELECT *, row_number() OVER (PARTITION BY profile, channel, thread ORDER BY message_id) AS pos FROM visible
      ) hits WHERE pos = 1 ORDER BY at DESC LIMIT ${LIMIT}
    `.execute(this.#store.db);
    for (const { profile, channel, id, text } of rows) {
      const title = headline(copyReplyText(text));
      if (title) matches.push({ source: "slack", profile, channel, id, title });
    }
    const published = new Set(shared.map(row => row.key));
    return matches.map(item => Object.assign(item, { published: published.has(keyOf(item)) }));
  }

  async #threadCopy(item: Item): Promise<Copy | null> {
    const { rows } = await sql<{ text: string }>`
      ${slack([item.profile], sql`t.channel = ${item.channel}`, this.#store.kind === "postgres")} SELECT text FROM visible WHERE thread = ${item.id} ORDER BY message_id
    `.execute(this.#store.db);
    const text = rows.map(row => copyReplyText(row.text)).filter(Boolean).join("\n");
    return text ? { title: headline(text), text } : null;
  }

  async share(home: string, item: Item & { published: boolean }) {
    const key = keyOf(item);
    if (!item.published) {
      await this.#store.deleteKv(key);
      return "ok";
    }
    if (!listProfiles(home).includes(item.profile)) return "missing";
    if (await this.#store.getKv(key)) return "ok";
    const copy = item.source === "doc" ? documentCopy(home, item) : await this.#threadCopy(item);
    if (!copy) return "missing";
    const value = JSON.stringify({ ...copy, published_at: Math.floor(Date.now() / 1000) });
    if (Buffer.byteLength(value) > MAX_BYTES) return "oversize";
    await this.#store.db.insertInto("kv").values({ key, value }).onConflict(oc => oc.column("key").doNothing()).execute();
    return "ok";
  }
}
