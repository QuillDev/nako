import { z } from "zod";
import { DOC_MIME, FOLDER_MIME, type RealGoogleBackend, SHEET_MIME } from "../docs/google.ts";

const fields = "id,name,mimeType,version,trashed,capabilities(canCopy,canModifyContent),copyRequiresWriterPermission,downloadRestrictions(effectiveDownloadRestrictionWithContext)";
const shortcut = "application/vnd.google-apps.shortcut";
export const driveId = z.string().regex(/^[\w-]{10,180}$/);
export const driveName = z.string().min(1).max(512).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const entry = z.object({
  id: driveId, name: driveName,
  mimeType: z.string(), trashed: z.literal(false), version: z.string().min(1),
  capabilities: z.object({ canModifyContent: z.boolean(), canCopy: z.boolean().optional() }),
  downloadRestrictions: z.object({ effectiveDownloadRestrictionWithContext: z.object({
    restrictedForWriters: z.boolean().optional(), restrictedForReaders: z.boolean().optional(),
  }).optional() }).optional(),
  copyRequiresWriterPermission: z.boolean().optional(),
});
const permissions = z.object({ permissions: z.array(z.object({
  type: z.string(), emailAddress: z.string().optional(), role: z.string(), deleted: z.boolean().optional(), expirationTime: z.string().optional(),
})).optional() });

// A positive result is proof of direct or inherited user access. Don't infer group
// membership, expose other principals or assume a shared drive returns its ACL.
export function requesterAccess(raw: unknown, email?: string) {
  const entries = email && permissions.safeParse(raw).data?.permissions;
  if (!entries) return {};
  const editor = entries.find(p => p.type === "user" && !p.deleted && p.emailAddress?.toLowerCase() === email &&
    ["owner", "organizer", "fileOrganizer", "writer"].includes(p.role) && (!p.expirationTime || Date.parse(p.expirationTime) > Date.now()));
  return { requesterCanEdit: !!editor, owner: editor?.role === "owner" };
}
export const accessFields = ",permissions(type,emailAddress,role,deleted,expirationTime)";
const listing = z.object({ files: z.array(z.unknown()), nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional() });
export type DriveCall = { api: RealGoogleBackend; signal: AbortSignal; check: () => Promise<void> };

function match(raw: unknown, email?: string) {
  const parsed = entry.safeParse(raw);
  if (!parsed.success) return;
  const { id, name, mimeType, version, copyRequiresWriterPermission, downloadRestrictions } = parsed.data;
  const limits = downloadRestrictions?.effectiveDownloadRestrictionWithContext;
  const viewerLimit = copyRequiresWriterPermission || limits?.restrictedForReaders;
  const writable = parsed.data.capabilities.canModifyContent;
  if (!mimeType || limits?.restrictedForWriters || (viewerLimit && !writable)) return;
  if (mimeType === shortcut || (mimeType !== FOLDER_MIME && !parsed.data.capabilities.canCopy)) return;
  return { id, version, writable, name, ...driveLink(id, mimeType), ...requesterAccess(raw, email) };
}

export function driveLink(id: string, mimeType: string) {
  const service: File["service"] | undefined = mimeType === DOC_MIME ? "docs" : mimeType === SHEET_MIME ? "sheets" : undefined;
  const url = mimeType === FOLDER_MIME ? `https://drive.google.com/drive/folders/${id}` : service === "docs" ? `https://docs.google.com/document/d/${id}/edit` :
    service === "sheets" ? `https://docs.google.com/spreadsheets/d/${id}/edit` : `https://drive.google.com/open?id=${id}`;
  return { service, url };
}
type Match = NonNullable<ReturnType<typeof match>>;
export type File = { id: string; service: "docs" | "sheets" };
export type Target = { file: File; name?: string; version?: string; query?: string; ambiguous?: boolean };

async function lookup(call: DriveCall, query: string, safe: (data: object) => Promise<void>, email?: string, sheetsOnly = false) {
  const escaped = query.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const params = new URLSearchParams({
    q: `trashed = false and mimeType != '${shortcut}'${sheetsOnly ? ` and (mimeType = '${SHEET_MIME}' or mimeType = '${FOLDER_MIME}')` : ''} and name contains '${escaped}'`,
    fields: `nextPageToken,incompleteSearch,files(${fields}${email ? accessFields : ""})`, supportsAllDrives: "true", includeItemsFromAllDrives: "true",
    pageSize: "10", orderBy: "modifiedTime desc",
  });
  const page = listing.parse(await call.api.documentRequest("drive", `?${params}`, call.signal));
  const partial = !!page.nextPageToken || page.incompleteSearch;
  const files: Match[] = [];
  for (const raw of page.files) {
    const file = match(raw, email);
    if (!file || (sheetsOnly && file.service !== "sheets" && !file.url.includes("/folders/")) || !file.name.toLowerCase().startsWith(query.toLowerCase())) continue;
    try { await safe({ name: file.name, url: file.url }); } catch { continue; }
    files.push(file);
  }
  const results = (matches: Match[]) => {
    const exact = matches.filter(file => file.name.toLowerCase() === query.toLowerCase());
    return exact.length ? exact : matches;
  };
  const all = results(files);
  const unique = !partial && files.length === page.files.length && all.length === 1 ? all[0] : undefined;
  return { partial, unique, visible: all };
}

export async function metadata(call: DriveCall, target: { file: Pick<Match, "id" | "service">; version?: string; name?: string }, email?: string) {
  const { file, version, name } = target;
  const select = fields + (email && file.service === "sheets" ? accessFields : "");
  const live = match(await call.api.documentRequest("drive", `${file.id}?supportsAllDrives=true&fields=${select}`, call.signal), email);
  if (!live || live.id !== file.id || live.service !== file.service || (name && name !== live.name) || (version && version !== live.version)) throw Error();
  return live;
}

export function driveSearch(safe: (data: object) => Promise<void>, email?: string, sheetsOnly = false) {
  const discovered = new Map<string, Target>();
  async function verify(call: DriveCall, target: Target, edit: boolean) {
    if (edit && target.query && (await lookup(call, target.query, safe, undefined, sheetsOnly)).unique?.id !== target.file.id) throw Error();
    const file = await metadata(call, target, email);
    if (edit && !file.writable) throw Error();
    await safe({ name: file.name, url: file.url });
    return file;
  }
  async function search(call: DriveCall, query: string) {
    const { partial, unique, visible } = await lookup(call, query, safe, email, sheetsOnly);
    if (partial) return { error: "Incomplete results. Narrow the filename and try again." };
    await call.check();
    for (const { id, service, url, name, version } of visible) {
      if (service) discovered.set(url, { file: { id, service }, version, name, query, ambiguous: unique?.id !== id });
    }
    return { files: visible.map(({ name, url, requesterCanEdit }) => requesterCanEdit === undefined ? { name, url } : { name, url, requesterCanEdit }) };
  }
  return { search, discovered, verify };
}
