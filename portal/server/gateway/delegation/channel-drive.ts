import { z } from "zod";
import type { TurnRequest } from "../../../../agent/src/agent/runtime.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { googleViewerDomain } from "../../../../agent/src/providers/work.ts";
import { DOC_MIME, SHEET_MIME } from "../docs/google.ts";
import { sharedLinks } from "./team-documents.ts";
import { driveLink } from "./team-drive.ts";
import type { Delegation } from "./types.ts";
import type { Get } from "./work-google.ts";

type Source = NonNullable<NonNullable<TurnRequest["slackEvent"]>["google"]>;
const fields = "id,name,mimeType,version,trashed,inheritedPermissionsDisabled,capabilities(canCopy,canDownload),copyRequiresWriterPermission,downloadRestrictions(effectiveDownloadRestrictionWithContext),permissions(type,role,emailAddress,domain,allowFileDiscovery,expirationTime,deleted,view)";
const file = z.object({
  id: z.string().regex(/^[\w-]+$/), name: z.string(), version: z.string().min(1), trashed: z.literal(false),
  mimeType: z.enum([DOC_MIME, SHEET_MIME]), capabilities: z.object({ canCopy: z.literal(true), canDownload: z.literal(true) }),
  inheritedPermissionsDisabled: z.literal(false).optional(), copyRequiresWriterPermission: z.literal(false).optional(),
  downloadRestrictions: z.object({ effectiveDownloadRestrictionWithContext: z.object({
    restrictedForReaders: z.literal(false).optional(), restrictedForWriters: z.literal(false).optional(),
  }).optional() }).optional(),
  permissions: z.array(z.object({
    type: z.string(), role: z.string(), emailAddress: z.string().optional(), domain: z.string().optional(),
    allowFileDiscovery: z.boolean().optional(), expirationTime: z.string().optional(), deleted: z.boolean().optional(), view: z.string().optional(),
  })),
});
type File = z.infer<typeof file>;

async function metadata(get: Get, id: string) {
  const item = await get(z.string().transform(text => file.safeParse(JSON.parse(text)).data), `/${id}`, { fields, supportsAllDrives: "true" });
  if (item?.id === id) return item;
}

export function channelDrive({ runtime: { rootHome, store } }: Delegation, source: Source, raw: string) {
  // A link grant proves nothing for discovery. Only use genuine Doc/Sheet links in the live Slack event.
  const supplied = sharedLinks(raw);
  const pins = new Map<string, string>();
  const bindings = new ChatBindings(store);

  async function audience() {
    const viewers = await source.viewers?.();
    if (!viewers?.users.length) throw Error("Unknown audience");
    const users = await Promise.all(viewers.users.map(async ({ id, email }) => {
      const address = email.toLowerCase();
      const link = viewers.private && await bindings.resolve("slack", id);
      const domain = link && await googleViewerDomain(rootHome, store, link.accountId, address);
      return { address, domain };
    }));
    return (item: File) => {
      const live = item.permissions.filter(p => !p.deleted && !p.view &&
        ["reader", "commenter", "writer", "fileOrganizer", "organizer", "owner"].includes(p.role) &&
        (p.expirationTime === undefined || Date.parse(p.expirationTime) > Date.now()));
      const linked = supplied.has(driveLink(item.id, item.mimeType).url);
      const discoverable = live.filter(p => p.allowFileDiscovery || linked);
      if (discoverable.some(p => p.type === "anyone")) return true;
      // Public channels have readers outside the current membership. Never infer groups or hosted domains.
      return viewers.private && users.every(({ address, domain }) =>
        live.some(p => p.type === "user" && p.emailAddress?.toLowerCase() === address) ||
        (domain && discoverable.some(p => p.type === "domain" && p.domain?.toLowerCase() === domain)));
    };
  }

  // Return only fresh, positively authorized metadata. Never send ACLs, private matches, counts or page tokens to the model.
  async function select(get: Get, ids: string[]) {
    const items = await Promise.all(ids.map(id => metadata(get, id)));
    const allowed = await audience();
    return items.flatMap(item => {
      if (!item || !allowed(item)) return [];
      const { id, name, mimeType, version } = item;
      if (pins.has(id) ? pins.get(id) !== version : pins.size >= 10) return [];
      pins.set(id, version);
      return [{ id, name, mimeType, ...driveLink(id, mimeType) }];
    });
  }
  async function verify(get: Get) {
    const ids = [...pins.keys()];
    if (ids.length && (await select(get, ids)).length !== ids.length) throw Error("Audience or document changed");
  }
  return { select, verify, hasResults: () => pins.size > 0 };
}
