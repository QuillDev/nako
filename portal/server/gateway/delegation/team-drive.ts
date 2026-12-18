import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { z } from "zod";
import { DOC_MIME, FOLDER_MIME, type RealGoogleBackend, SHEET_MIME } from "../docs/google.ts";
import type { ModulePolicy } from "../policy.ts";
import type { TurnRequest } from "../runtime.ts";
import { priorDM, requesterDM } from "./team-drive-dm.ts";
import type { Delegation } from "./types.ts";

const fields = "id,name,mimeType,version,trashed,resourceKey,capabilities(canCopy,canModifyContent),copyRequiresWriterPermission,downloadRestrictions(effectiveDownloadRestrictionWithContext),permissions(type,role,allowFileDiscovery,deleted,view,expirationTime)";
const shortcut = "application/vnd.google-apps.shortcut";
const entry = z.object({
  id: z.string().regex(/^[\w-]{10,180}$/), name: z.string().min(1).max(512),
  mimeType: z.string(), trashed: z.literal(false), version: z.string().min(1),
  capabilities: z.object({ canModifyContent: z.boolean(), canCopy: z.literal(true) }),
  downloadRestrictions: z.object({ effectiveDownloadRestrictionWithContext: z.object({
    restrictedForWriters: z.boolean().optional(), restrictedForReaders: z.boolean().optional(),
  }).optional() }).optional(),
  copyRequiresWriterPermission: z.boolean().optional(), resourceKey: z.string().optional(),
  permissions: z.array(z.object({ type: z.string(), role: z.string(), allowFileDiscovery: z.boolean().optional(),
    deleted: z.boolean().optional(), view: z.string().optional(), expirationTime: z.string().optional() })).optional(),
});
const listing = z.object({ files: z.array(z.unknown()), nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional() });
export type DriveCall = { api: RealGoogleBackend; signal: AbortSignal; check: () => Promise<void>; privateChat: boolean };

function match(raw: unknown) {
  const parsed = entry.safeParse(raw);
  if (!parsed.success) return;
  const { id, name, mimeType, version, permissions, resourceKey, copyRequiresWriterPermission, downloadRestrictions } = parsed.data;
  const limits = downloadRestrictions?.effectiveDownloadRestrictionWithContext;
  const viewerLimit = copyRequiresWriterPermission || limits?.restrictedForReaders;
  const writable = parsed.data.capabilities.canModifyContent;
  if (!mimeType || limits?.restrictedForWriters || (viewerLimit && !writable)) return;
  if ([shortcut, FOLDER_MIME].includes(mimeType) || /[\p{Cc}\p{Cf}]/u.test(name)) return;
  const service: File["service"] | undefined = mimeType === DOC_MIME ? "docs" : mimeType === SHEET_MIME ? "sheets" : undefined;
  const url = service === "docs" ? `https://docs.google.com/document/d/${id}/edit` :
    service === "sheets" ? `https://docs.google.com/spreadsheets/d/${id}/edit` : `https://drive.google.com/open?id=${id}`;
  // Missing or partial ACLs (including shared drives) are never evidence of public visibility.
  const listed = !viewerLimit && !resourceKey && permissions?.some(p => p.type === "anyone" && p.allowFileDiscovery === true && !p.deleted &&
    !p.view && !p.expirationTime && ["reader", "commenter", "writer"].includes(p.role));
  return { id, service, version, listed, writable, name, url };
}
type Match = NonNullable<ReturnType<typeof match>>;
export type File = { id: string; service: "docs" | "sheets" };
export type Target = { file: File; name?: string; version?: string; query?: string; ambiguous?: boolean };

async function lookup(call: DriveCall, query: string, safe: (data: object) => Promise<void>) {
  const escaped = query.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const params = new URLSearchParams({
    q: `trashed = false and mimeType != '${FOLDER_MIME}' and mimeType != '${shortcut}' and name contains '${escaped}'`,
    fields: `nextPageToken,incompleteSearch,files(${fields})`, supportsAllDrives: "true", includeItemsFromAllDrives: "true",
    pageSize: "10", orderBy: "modifiedTime desc",
  });
  const page = listing.parse(await call.api.documentRequest("drive", `?${params}`, call.signal));
  const partial = !!page.nextPageToken || page.incompleteSearch;
  const files: Match[] = [];
  for (const raw of page.files) {
    const file = match(raw);
    if (!file || !file.name.toLowerCase().startsWith(query.toLowerCase())) continue;
    try { await safe({ name: file.name, url: file.url }); } catch { continue; }
    files.push(file);
  }
  const results = (matches: Match[]) => {
    const exact = matches.filter(file => file.name.toLowerCase() === query.toLowerCase());
    return exact.length ? exact : matches;
  };
  const all = results(files);
  const unique = !partial && files.length === page.files.length && all.length === 1 ? all[0] : undefined;
  return { partial, unique, visible: results(files.filter(file => call.privateChat || file.listed)) };
}

function specific(query: string, message: string, file: Match) {
  const phrase = query.toLowerCase();
  const words = message.toLowerCase().replace(/<[^>]*>|https?:\/\/\S+/gu, " ");
  const literal = RegExp.escape(phrase);
  if (!new RegExp(`(?:^|[^\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "u").test(words)) return false;
  return file.name.toLowerCase() === phrase || ((phrase.match(/[\p{L}\p{N}]{2,}/gu)?.length ?? 0) >= 2 &&
      !/^[\p{L}\p{N}]/u.test(file.name.slice(query.length)));
}

export async function metadata(call: DriveCall, target: { file: Pick<Match, "id" | "service">; version?: string; name?: string }) {
  const { file, version, name } = target;
  const live = match(await call.api.documentRequest("drive", `${file.id}?supportsAllDrives=true&fields=${fields}`, call.signal));
  if (!live || live.id !== file.id || live.service !== file.service || (name && name !== live.name) || (version && version !== live.version)) throw Error();
  return live;
}

export function driveSearch(ctx: Delegation, request: TurnRequest, config: AppConfig, safe: (data: object) => Promise<void>, send?: ModulePolicy["sendTeamDM"]) {
  const discovered = new Map<string, Target>();
  async function verify(call: DriveCall, target: Target, edit: boolean) {
    if (edit && target.query && (await lookup(call, target.query, safe)).unique?.id !== target.file.id) throw Error();
    const file = await metadata(call, target);
    if (!(call.privateChat || file.listed) || (edit && !file.writable)) throw Error();
    await safe({ name: file.name, url: file.url });
    return file;
  }
  async function offer(call: DriveCall, file: Match, forEdit: boolean, query?: string) {
    if (!send || call.privateChat || file.listed) return;
    const edit = forEdit && !!file.service && file.writable;
    const check = async () => {
      const live = await metadata(call, { file, version: file.version, name: file.name });
      if ((edit && !live.writable) || (query && (await lookup(call, query, safe)).unique?.id !== file.id)) throw Error();
      await safe({ name: file.name, url: file.url });
      await call.check();
    };
    await requesterDM(ctx, request, config, send, file, check, edit, query).catch(() => {});
  }
  async function search(call: DriveCall, query: string, forEdit: boolean) {
    const { partial, unique, visible } = await lookup(call, query, safe);
    if (partial && call.privateChat) return { error: "Incomplete results. Narrow the filename and try again." };
    if (unique && !call.privateChat && !unique.listed && (specific(query, request.platformMessage?.rawText ?? "", unique) ||
        (forEdit && await priorDM(ctx, request, query, unique.id)))) await offer(call, unique, forEdit, query);
    await call.check();
    // Never put private names, counts, URLs or delivery status into shared tool results.
    for (const { id, service, url, name, version } of visible) {
      if (service) discovered.set(url, { file: { id, service }, version, name, query, ambiguous: unique?.id !== id });
    }
    return { files: visible.map(({ name, url }) => ({ name, url })) };
  }
  return { search, discovered, verify, offer };
}
