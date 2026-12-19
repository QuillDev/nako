import { z } from "zod";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { DOC_MIME, SHEET_MIME } from "../docs/google.ts";
import type { channelDrive } from "./channel-drive.ts";

const endpoints = {
  drive: "https://www.googleapis.com/drive/v3/files",
  gmail: "https://gmail.googleapis.com/gmail/v1/users/me/messages",
  calendar: "https://www.googleapis.com/calendar/v3/calendars/primary/events",
};
type Product = keyof typeof endpoints;
type Auth = { bearer: (product: Product) => Promise<string>; reject: (token: string) => Promise<void> };
export type Get = <T>(schema: z.ZodType<T>, suffix: string, params: Record<string, string>) => Promise<T>;
const jsonText = z.string().transform((text, ctx): unknown => {
  try { return JSON.parse(text); } catch {
    ctx.addIssue({ code: "custom", message: "Invalid Google response" });
    return z.NEVER;
  }
});
const denied = "Google access unavailable. Check Connected accounts in Portal. Do not try another login.";
const failed = "Google read failed. No results returned.";
const tooLarge = "Google result too large. Narrow the search or read a smaller item.";

async function read(auth: Auth, product: Product, call: Pick<ToolContext, "signal" | "checkAccess">, run: (get: Get) => Promise<object>) {
  let error = denied;
  let status: number | undefined;
  try {
    const timeout = AbortSignal.timeout(30_000);
    const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout;
    signal.throwIfAborted();
    const token = await auth.bearer(product);
    if (!token) return { error };
    let bytes = 0;
    const result = await run(async (schema, suffix, params) => {
      error = denied;
      await call.checkAccess?.();
      signal.throwIfAborted();
      error = failed;
      const response = await fetch(`${endpoints[product]}${suffix}?${new URLSearchParams(params)}`, {
        method: "GET", headers: { Authorization: `Bearer ${token}` }, signal, redirect: "error", proxy: false, verbose: false,
      });
      if (!response.ok) {
        status = response.status;
        if (status === 401 || status === 403) error = denied;
        if (status === 404) error = "Google item not found or not accessible.";
        await response.body?.cancel().catch(() => {});
        if (status === 401) await auth.reject(token);
        throw Error();
      }
      if (!response.body) throw Error();
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 10 * 1024 * 1024) {
          error = tooLarge;
          throw Error();
        }
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      if (text.includes(token)) throw Error();
      return schema.parse(text);
    });
    await call.checkAccess?.();
    signal.throwIfAborted();
    const output = JSON.stringify(result);
    if (output.length > 64_000) return { error: tooLarge };
    if (output.includes(token)) return { error: failed };
    return result;
  } catch { return { error, status }; }
}

const id = z.string().regex(/^[\w-]{1,1024}$/);
const searchTerm = z.string().trim().min(1).max(1024);
const pagination = { limit: z.int().min(1).max(20).default(10), pageToken: z.string().min(1).max(4096).optional() };
const nextPageToken = pagination.pageToken;
const startOffset = z.int().min(0).max(10 * 1024 * 1024).default(0);
function excerpt(text: string, start: number) {
  const end = start + 24_000;
  return { text: text.slice(start, end), nextOffset: text.length > end ? end : undefined };
}

const file = z.object({ id, name: z.string(), mimeType: z.string(), modifiedTime: z.string().optional(), webViewLink: z.string().optional() });
const fileFields = "id,name,mimeType,modifiedTime,webViewLink";
const files = jsonText.pipe(z.object({ files: z.array(file), incompleteSearch: z.boolean().optional(), nextPageToken }));
const fileDetails = jsonText.pipe(file);

const header = z.object({ name: z.string(), value: z.string() });
const messages = jsonText.pipe(z.object({ messages: z.array(z.object({ id })).default([]), nextPageToken }));
const mimePart = z.object({
  headers: z.array(header).optional(), mimeType: z.string().optional(), filename: z.string().optional(),
  body: z.object({ data: z.string().optional() }).optional(), parts: z.array(z.unknown()).optional(),
});

const message = jsonText.pipe(z.object({ id, threadId: id.optional(), snippet: z.string().optional(), payload: mimePart }));

function messageSummary({ payload, ...summary }: z.infer<typeof message>) {
  const headers = payload.headers?.filter(h => /^(from|to|cc|date|subject)$/i.test(h.name));
  return { ...summary, headers };
}

function messageText(raw: unknown) {
  const pending = [raw];
  const plain: string[] = [];
  const html: string[] = [];
  while (pending.length) {
    const part = mimePart.parse(pending.pop());
    if (part.filename || part.headers?.some(h => /^content-disposition$/i.test(h.name) && /^\s*attachment\b/i.test(h.value))) continue;
    if (part.parts) pending.push(...part.parts.toReversed());
    if (!part.body?.data) continue;
    if (part.mimeType === "text/plain") plain.push(Buffer.from(part.body.data, "base64url").toString());
    if (part.mimeType === "text/html") html.push(Buffer.from(part.body.data, "base64url").toString());
  }
  if (plain.length || !html.length) return plain.join("\n");
  return new HTMLRewriter().on("*", { element(element) {
    if (["script", "style", "head"].includes(element.tagName)) { element.remove(); return; }
    if (["p", "br", "div", "tr", "li"].includes(element.tagName)) element.before("\n");
    element.removeAndKeepContent();
  } }).onDocument({ comments(comment) { comment.remove(); } }).transform(html.join("\n")).trim();
}

const when = z.object({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() });
const person = z.object({ email: z.string().optional(), displayName: z.string().optional(), responseStatus: z.string().optional() });
const event = z.object({
  id, summary: z.string().optional(), status: z.string().optional(), start: when.optional(), end: when.optional(),
  location: z.string().optional(), htmlLink: z.string().optional(), organizer: person.optional(),
});
const eventFields = "id,summary,status,start,end,location,htmlLink,organizer(email,displayName)";
const events = jsonText.pipe(z.object({ items: z.array(event), nextPageToken, timeZone: z.string().optional() }));
const eventDetails = jsonText.pipe(event.extend({
  description: z.string().optional(), hangoutLink: z.string().optional(), attendees: z.array(person).optional(), attendeesOmitted: z.boolean().optional(),
}));
const time = z.iso.datetime({ offset: true });

type Channel = ReturnType<typeof channelDrive>;
export async function verifyChannel(auth: Auth, channel: Channel, checkAccess: () => Promise<void>) {
  const result = await read(auth, "drive", { checkAccess }, async get => {
    await channel.verify(get);
    return { verified: true };
  });
  if (!("verified" in result)) throw Error("Drive unavailable");
}

export function googleTools(auth: Auth, channel?: Channel): RegisteredTool[] {
  return [
    defineTool({
      name: "google_drive_search",
      description: "Search your connected Google Drive by words in the name or full text. Omit query to list recent files. Optionally restrict to one folder.",
      parameters: z.strictObject({ query: searchTerm.optional(), folderId: id.optional(), ...pagination }),
      execute: ({ query, folderId, limit, pageToken }, call) => read(auth, "drive", call, async get => {
        const term = query?.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
        const q = ["trashed = false", term && `(name contains '${term}' or fullText contains '${term}')`, folderId && `'${folderId}' in parents`];
        const page = await get(files, "", {
          q: q.filter(Boolean).join(" and "), fields: `nextPageToken,incompleteSearch,files(${fileFields})`,
          supportsAllDrives: "true", includeItemsFromAllDrives: "true", ...(!term && { orderBy: "modifiedTime desc" }),
          pageSize: String(limit), ...(pageToken && { pageToken }),
        });
        if (!channel) return page;
        return { files: await channel.select(get, page.files.slice(0, 10).map(item => item.id)) };
      }),
    }),
    defineTool({
      name: "google_drive_read",
      description: "Read a connected Drive file by ID. Google Docs include Markdown, Sheets include first-tab CSV, other files metadata only. Continue with offset=nextOffset.",
      parameters: z.strictObject({ fileId: id, offset: startOffset }),
      execute: ({ fileId, offset }, call) => read(auth, "drive", call, async get => {
        const path = `/${id.parse(fileId)}`;
        const meta = channel ? (await channel.select(get, [fileId]))[0] : await get(fileDetails, path, { fields: fileFields, supportsAllDrives: "true" });
        if (!meta) throw Error("Unavailable");
        const mimeType = meta.mimeType === DOC_MIME ? "text/markdown" : meta.mimeType === SHEET_MIME ? "text/csv" : undefined;
        if (!mimeType) return meta;
        const text = await get(z.string(), `${path}/export`, { mimeType });
        if (channel) await channel.verify(get);
        return { ...meta, exportType: mimeType, ...excerpt(text, offset) };
      }),
    }),
    defineTool({
      name: "google_gmail_search",
      description: "Search your connected Gmail using Gmail query syntax, e.g. is:unread newer_than:7d. Returns message IDs, headers and snippets.",
      parameters: z.strictObject({ query: searchTerm, ...pagination, limit: z.int().min(1).max(10).default(5) }),
      execute: ({ query, limit, pageToken }, call) => read(auth, "gmail", call, async get => {
        const page = await get(messages, "", { q: query, maxResults: String(limit), ...(pageToken && { pageToken }) });
        const results = [];
        for (const { id: messageId } of page.messages.slice(0, limit)) {
          const mail = await get(message, `/${messageId}`, { format: "full", fields: "id,threadId,snippet,payload(headers)" });
          results.push(messageSummary(mail));
        }
        return { messages: results, nextPageToken: page.nextPageToken };
      }),
    }),
    defineTool({
      name: "google_gmail_read",
      description: "Read a connected Gmail message by ID, without attachments. Continue with offset=nextOffset.",
      parameters: z.strictObject({ messageId: id, offset: startOffset }),
      execute: ({ messageId, offset }, call) => read(auth, "gmail", call, async get => {
        const mail = await get(message, `/${id.parse(messageId)}`, { format: "full", fields: "id,threadId,snippet,payload" });
        return { ...messageSummary(mail), ...excerpt(messageText(mail.payload), offset) };
      }),
    }),
    defineTool({
      name: "google_calendar_search",
      description: "List or search events on your primary Google Calendar in an RFC3339 time window with time zone offsets. Includes recurring occurrences.",
      parameters: z.strictObject({ timeMin: time, timeMax: time, query: searchTerm.optional(), ...pagination }),
      execute: ({ timeMin, timeMax, query, limit, pageToken }, call) => read(auth, "calendar", call, async get => {
        return get(events, "", {
          timeMin, timeMax, singleEvents: "true", orderBy: "startTime", maxResults: String(limit), ...(query && { q: query }),
          ...(pageToken && { pageToken }), fields: `nextPageToken,timeZone,items(${eventFields})`,
        });
      }),
    }),
    defineTool({
      name: "google_calendar_read",
      description: "Read one event by ID from your primary Google Calendar, including description and up to 100 attendees.",
      parameters: z.strictObject({ eventId: id }),
      execute: ({ eventId }, call) => read(auth, "calendar", call, async get => {
        return get(eventDetails, `/${id.parse(eventId)}`, {
          maxAttendees: "100", fields: `${eventFields},description,hangoutLink,attendeesOmitted,attendees(email,displayName,responseStatus)`,
        });
      }),
    }),
  ];
}
