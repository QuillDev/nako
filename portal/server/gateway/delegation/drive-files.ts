import { createHash } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool } from "../../../../agent/src/tools/registry.ts";
import { FOLDER_MIME, PDF_MIME } from "../docs/google.ts";
import type { TurnRequest } from "../runtime.ts";
import { driveId, driveLink, driveName, type DriveCall, type driveSearch } from "./team-drive.ts";
import type { Delegation } from "./types.ts";

const url = z.string().max(2048);
const newName = z.string().trim().pipe(driveName);
const fileAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list"), url, cursor: z.uuid().optional() }),
  z.strictObject({ kind: z.literal("rename"), url, name: newName }),
  z.strictObject({ kind: z.literal("copy"), url, name: newName }),
  z.strictObject({ kind: z.literal("upload"), url, filename: driveName }),
  z.strictObject({ kind: z.literal("download"), url }),
]);
const createParams = "supportsAllDrives=true&ignoreDefaultVisibility=true&fields=id,name,mimeType,parents";
const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
type Drive = ReturnType<typeof driveSearch>;
type Item = Awaited<ReturnType<Drive["resolve"]>>;
type Safe = (data: object) => Promise<void>;

export function linkId(value: string) {
  const path = /^https:\/\/(?:drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders|file\/d)|docs\.google\.com\/(?:document|spreadsheets|presentation)\/(?:u\/\d+\/)?d)\/([\w-]{10,180})(?:\/(?:edit|view|preview|copy)?)?(?:[?#][^\s<>|"`]*)?$/;
  const open = /^https:\/\/drive\.google\.com\/open\?id=([\w-]{10,180})(?:[&#][^\s<>|"`]*)?$/;
  return (path.exec(value) ?? open.exec(value))?.[1];
}

// Preserve the creation key across upgrades. A lost response keeps the durable
// intent (including the upload digest), never permission to send it again.
export async function driveIntent<T>(ctx: Delegation, message: string | number, kind: string, body: object,
  receipt: z.ZodType<T>, send: () => Promise<unknown>) {
  const { requester, sessionId, runtime: { store } } = ctx;
  const event = ctx.eventId ?? [requester, sessionId, message];
  const key = `team-drive-${kind}:${createHash("sha256").update(JSON.stringify([event, body])).digest("hex")}`;
  const intent = { requester, sessionId, message, body, at: Date.now() };
  const claim = await store.db.insertInto("kv").values({ key, value: JSON.stringify(intent) })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claim) return receipt.parse(JSON.parse(await store.getKv(key) ?? "null"));
  const result = receipt.parse(await send());
  await store.setKv(key, JSON.stringify(result));
  return result;
}

export function driveWrite(ctx: Delegation, message: string | number, kind: "create" | "rename" | "copy" | "upload", body: object,
  expected: { id?: string; name: string; mimeType: string; parent?: string }, send: () => Promise<unknown>) {
  const receipt = z.object({ id: expected.id ? z.literal(expected.id) : driveId, name: z.literal(expected.name), mimeType: z.literal(expected.mimeType),
    ...(expected.parent && { parents: z.tuple([z.literal(expected.parent)]) }) });
  return driveIntent(ctx, message, kind, body, receipt, send);
}

function attachment(request: TurnRequest, filename: string) {
  const { attachments, inputs, initialImage, slackEvent } = request;
  if (slackEvent && slackEvent.fileCount !== attachments.length) throw Error();
  if (initialImage && attachments.length === 1 && basename(attachments[0]) === filename &&
      initialImage.message === request.history.at(-1)?.id && initialImage.text === request.text && initialImage.content === request.history.at(-1)?.content) {
    return { name: filename.replace(/\.[^.]*$/, "") + ".jpg", mimeType: "image/jpeg", bytes: Buffer.from(initialImage.base64, "base64") };
  }
  const files = inputs?.filter(file => file.filename === filename);
  if (files?.length !== 1 || inputs?.length !== attachments.length) throw Error();
  const mimeType = Bun.file(filename).type.split(";")[0] || "application/octet-stream";
  if (mimeType.startsWith("application/vnd.google-apps.")) throw Error();
  return { name: filename, mimeType, bytes: Buffer.from(files[0].data) };
}

function multipart(metadata: object, mimeType: string, bytes: Buffer<ArrayBuffer>) {
  const boundary = crypto.randomUUID();
  return new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`, bytes, `\r\n--${boundary}--\r\n`], { type: `multipart/related; boundary=${boundary}` });
}

// Unlike reading a rectangle, a copy/export includes hidden and protected data.
const dimensions = z.array(z.object({ hiddenByUser: z.literal(false).optional(), hiddenByFilter: z.literal(false).optional() }));
const transferable = z.object({ spreadsheetId: driveId, sheets: z.array(z.object({
  properties: z.object({ hidden: z.literal(false).optional(), sheetType: z.literal("GRID") }), protectedRanges: z.array(z.never()).optional(),
  data: z.array(z.object({ rowMetadata: dimensions.optional(), columnMetadata: dimensions.optional() })).optional(),
})).min(1) });
export async function exportFormat(call: DriveCall, file: Item, checkDoc: (call: DriveCall, id: string) => Promise<void>) {
  if (file.viewerLimit || file.inheritedPermissionsDisabled || !file.capabilities.canDownload) throw Error();
  if (file.service === "sheets") {
    const fields = "spreadsheetId,sheets(properties(hidden,sheetType),protectedRanges(protectedRangeId),data(rowMetadata(hiddenByUser,hiddenByFilter),columnMetadata(hiddenByUser,hiddenByFilter)))";
    const book = transferable.parse(await call.api.documentRequest("sheets", `${file.id}?fields=${fields}`, call.signal));
    if (book.spreadsheetId !== file.id) throw Error();
    return xlsx;
  }
  if (file.service === "docs") {
    await checkDoc(call, file.id);
    return PDF_MIME;
  }
  if (file.mimeType.startsWith("application/vnd.google-apps.")) throw Error();
}

export async function recheck(file: Item, resolve: () => Promise<Item>) {
  const live = await resolve();
  if (live.version !== file.version || live.mimeType !== file.mimeType || live.name !== file.name || live.inheritedPermissionsDisabled ||
      live.viewerLimit || !live.capabilities.canDownload || live.parents?.[0] !== file.parents?.[0]) throw Error();
  return live;
}

export type FileTools = {
  ctx: Delegation; request: TurnRequest; message: string | number; links: Iterable<string>; drive: Drive;
  connect: (call: ToolContext) => Promise<DriveCall>; authorize: () => Promise<void>; safe: Safe;
  safeBytes: (bytes: Buffer) => Promise<void>; checkDoc: (call: DriveCall, id: string) => Promise<void>;
};

export function driveFileTool({ ctx, request, message, links, drive, connect, authorize, safe, safeBytes, checkDoc }: FileTools) {
  const known = new Set(Array.from(links, linkId));
  async function download(tool: ToolContext, call: DriveCall, file: Item, resolve: () => Promise<Item>) {
    const { source, chat_type } = request.session;
    if (!tool.stageFile || (source !== "portal" && chat_type !== "dm")) throw Error();
    const format = await exportFormat(call, file, checkDoc);
    const bytes = await call.api.downloadWorkFile(file.id, call.signal, format);
    await safeBytes(bytes);
    await recheck(file, resolve);
    await authorize();
    const extension = format === PDF_MIME ? ".pdf" : format === xlsx ? ".xlsx" : /\.[a-zA-Z0-9]{1,12}$/.exec(file.name)?.[0] ?? "";
    const stem = extension && file.name.endsWith(extension) ? file.name.slice(0, -extension.length) : file.name;
    const slug = stem.replace(/[^a-zA-Z0-9_.-]+/g, "_").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 120 - extension.length) || "download";
    return tool.stageFile(slug + extension, bytes);
  }

  async function execute(input: z.infer<typeof fileAction>, tool: ToolContext) {
    const id = linkId(input.url);
    if (!id) throw Error();
    await authorize();
    await safe(input);
    const call = await connect(tool);
    const { api, signal } = call;
    const resolve = () => drive.resolve(call, id, known.has(id) || drive.confirmed.has(id));
    const file = await resolve();
    const { kind } = input;
    if (kind === "list") {
      if (file.mimeType !== FOLDER_MIME || !file.capabilities.canListChildren) throw Error();
      const page = await drive.list(call, id, input.cursor);
      await authorize();
      return page;
    }
    if (kind === "upload") {
      if (file.mimeType !== FOLDER_MIME || !file.capabilities.canAddChildren) throw Error();
      const { name, mimeType, bytes } = attachment(request, input.filename);
      await safeBytes(bytes);
      const metadata = { name, mimeType, parents: [id] };
      const digest = createHash("sha256").update(bytes).digest("hex");
      return driveWrite(ctx, message, kind, { ...metadata, digest }, { name, mimeType, parent: id }, () => api.documentRequest("drive",
        `?uploadType=multipart&${createParams}`, signal, multipart(metadata, mimeType, bytes)));
    }
    const { mimeType, capabilities } = file;
    if (kind === "rename") {
      if (!capabilities.canRename) throw Error();
      const { name } = input;
      return driveWrite(ctx, message, kind, { id, name }, { id, name, mimeType }, () => api.documentRequest("drive",
        `${id}?supportsAllDrives=true&fields=id,name,mimeType`, signal, { name }, "PATCH"));
    }
    if (kind === "download") return download(tool, call, file, resolve);
    await exportFormat(call, file, checkDoc);
    if (file.parents?.length !== 1) throw Error();
    const parent = file.parents[0];
    const folder = await drive.resolve(call, parent, true);
    if (folder.mimeType !== FOLDER_MIME || !folder.capabilities.canAddChildren) throw Error();
    await recheck(file, resolve);
    const body = { name: input.name, parents: [parent] };
    return driveWrite(ctx, message, kind, { id, ...body }, { name: input.name, mimeType, parent },
      () => api.documentRequest("drive", `${id}/copy?${createParams}`, signal, body));
  }
  return defineTool({ name: "team_drive_file", parameters: z.strictObject({ action: fileAction }),
    description: "Current work request only. Use the human link or a unique team_search_drive URL. List a folder (reuse cursor for more), rename, copy a file in place, upload this message's attachment by filename to a folder URL (single image becomes JPEG), or download privately. Downloads are original bytes, Docs as PDF or visible unprotected Sheets as XLSX. Return the exact MEDIA: line. No sharing changes.",
    async execute({ action }, tool) {
      try {
        const result = await execute(action, tool);
        if (!("id" in result)) return result;
        const output = { name: result.name, url: driveLink(result.id, result.mimeType).url };
        await safe(output);
        await authorize();
        drive.confirmed.add(result.id);
        return output;
      } catch { return { error: "Work Drive action unavailable or unconfirmed. Check access, restrictions and the exact target. Verify any uncertain write before retrying." }; }
    },
  });
}
