import { type DriveFileMeta, FOLDER_MIME, type ModuleContext, RealGoogleBackend } from "../api.ts";
import { checkFiles, type CommentBackend, type CommentSource, WatchedFiles } from "./watch.ts";

const TYPES = ["google.workspace.drive.comment.v3.created", "google.workspace.drive.reply.v3.created"];
const FILE = "//drive.googleapis.com/files/";
const DRIVE = "//drive.googleapis.com/drives/";
const DAY = 86_400_000;
type Client = Pick<RealGoogleBackend, "eventRequest">;
type Subscription = {
  name: string;
  targetResource: string;
  notificationEndpoint: { pubsubTopic: string };
  eventTypes: string[];
  driveOptions?: { includeDescendants?: boolean };
  expireTime: string;
  state: string;
};
type Page = { subscriptions?: Subscription[]; nextPageToken?: string };
type Delivery = { ackId: string; message: { attributes?: Record<string, string>; data?: string } };

/** Workspace Events has no user-wide target. A folder or shared drive covers its descendants,
 * but a direct share outside those trees needs a target of its own. */
async function discover(drive: CommentBackend) {
  const [root, drives, shared] = await Promise.allSettled([drive.getFileMeta("root"), drive.sharedDriveIds(), drive.sharedWithMe()]);
  const targets = new Map<string, boolean>();
  if (root.status === "fulfilled") targets.set(FILE + root.value.id, true);
  if (drives.status === "fulfilled") for (const id of drives.value) targets.set(DRIVE + id, true);
  if (shared.status === "fulfilled") {
    for (const file of shared.value) {
      if (file.driveId && targets.has(DRIVE + file.driveId)) continue;
      targets.set(FILE + file.id, file.mimeType === FOLDER_MIME);
    }
  }
  return { targets, failure: [root, drives, shared].find((result) => result.status === "rejected") };
}

async function subscriptions(client: Client, topic: string, signal: AbortSignal) {
  const query = new URLSearchParams({ filter: `event_types:"${TYPES[0]}"` });
  const current: Subscription[] = [];
  for (;;) {
    const page = await client.eventRequest<Page>("workspaceevents", `subscriptions?${query}`, signal);
    for (const sub of page.subscriptions ?? []) {
      if (sub.notificationEndpoint.pubsubTopic === topic && (sub.targetResource.startsWith(FILE) || sub.targetResource.startsWith(DRIVE))
        && sub.eventTypes.length === TYPES.length && TYPES.every((type) => sub.eventTypes.includes(type))) current.push(sub);
    }
    if (!page.nextPageToken) break;
    query.set("pageToken", page.nextPageToken);
  }
  return current;
}

/** Re-read Google's state after restarts and uncertain writes. A partial discovery must never
 * remove subscriptions or prevent renewals of the explicit watches. */
export async function syncSubscriptions(client: CommentBackend, topic: string, files: string[], signal: AbortSignal, state?: {
  retries: Map<string, number>; discovery: Awaited<ReturnType<typeof discover>>; writing: () => void;
}) {
  const { targets, failure } = state?.discovery ?? await discover(client);
  const retries = state?.retries ?? new Map<string, number>();
  const desired = new Map(files.map((id) => [FILE + id, false]));
  for (const [target, recursive] of targets) desired.set(target, recursive);
  const current = await subscriptions(client, topic, signal);

  async function change(method: string, path: string, body?: unknown) {
    const operation = await client.eventRequest<{ error?: { message: string } }>("workspaceevents", path, signal, method, body);
    if (operation.error) throw new Error(operation.error.message);
  }
  // At most twenty writes per 15s pass (Google allows 100/user/minute). A bad target must
  // leave room for the next batch, even if every write in this one fails.
  const changes: Promise<void>[] = [];
  let more = false;
  function schedule(target: string, method: string, path: string, body?: unknown) {
    if ((retries.get(target) ?? 0) > Date.now()) return;
    if (changes.length >= 20) {
      more = true;
      return;
    }
    if (!changes.length) state?.writing();
    changes.push(change(method, path, body).catch((error) => {
      retries.set(target, Date.now() + 15 * 60_000);
      throw error;
    }));
  }
  for (const sub of current) {
    const target = sub.targetResource;
    const recursive = desired.get(target);
    desired.delete(target);
    if (recursive && !sub.driveOptions?.includeDescendants) {
      // Descendant coverage is immutable. Recreate on the next pass after deletion.
      schedule(target, "DELETE", sub.name);
      more = true;
    } else if (recursive === undefined) {
      if (!failure) schedule(target, "DELETE", sub.name);
    } else if (sub.state === "SUSPENDED") schedule(target, "POST", `${sub.name}:reactivate`, {});
    else if (Date.parse(sub.expireTime) < Date.now() + DAY) schedule(target, "PATCH", `${sub.name}?updateMask=ttl`, { ttl: "0s" });
  }
  for (const [targetResource, recursive] of desired) {
    schedule(targetResource, "POST", "subscriptions", {
      targetResource, eventTypes: TYPES, notificationEndpoint: { pubsubTopic: topic }, payloadOptions: { includeResource: false },
      ...(recursive ? { driveOptions: { includeDescendants: true } } : {}),
    });
  }
  const failed = (await Promise.allSettled(changes)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  if (failure) throw failure.reason;
  return more;
}

function fileId({ message }: Delivery): string | undefined {
  const type = message.attributes?.["ce-type"];
  if (!type || !TYPES.includes(type) || !message.data) return;
  try {
    const data = JSON.parse(Buffer.from(message.data, "base64").toString("utf8"));
    const item = type === TYPES[0] ? data.comment : data.reply;
    const id = item?.file_id ?? item?.fileId;
    return typeof id === "string" && /^[\w-]+$/.test(id) ? id : undefined;
  } catch {
    return;
  }
}

/** The queue is a wake-up only. Only Drive can supply text, authors and the thread's current state. */
export async function receive(ctx: ModuleContext, source: CommentSource, client: Client, queue: string, signal: AbortSignal) {
  const batch = await client.eventRequest<{ receivedMessages?: Delivery[] }>("pubsub", `${queue}:pull`, signal, "POST", { maxMessages: 50 });
  const messages = batch.receivedMessages ?? [];
  if (!messages.length || signal.aborted) return;
  const groups = new Map<string | undefined, string[]>();
  for (const message of messages) {
    const id = fileId(message);
    const group = groups.get(id) ?? [];
    group.push(message.ackId);
    groups.set(id, group);
  }
  const ackIds: string[] = [];
  let failure: unknown;
  for (const [id, group] of groups) {
    signal.throwIfAborted();
    try {
      if (id) await checkFiles(ctx, source, id);
      ackIds.push(...group);
    } catch (error) {
      failure = error;
    }
  }
  if (ackIds.length) await client.eventRequest("pubsub", `${queue}:acknowledge`, signal, "POST", { ackIds });
  if (failure) throw failure;
}

/** A dedicated topic and same-named pull subscription per profile. */
export function listen(ctx: ModuleContext, source: CommentSource, topic: string) {
  const queue = topic.replace("/topics/", "/subscriptions/");
  const subscriber = new RealGoogleBackend(ctx.profileHome, "drive-events");
  const stop = new AbortController();
  const deadline = () => AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]);
  let retryAt = 0;
  let nextSync = 0;
  let discovery: Awaited<ReturnType<typeof discover>> | undefined;
  let requested = false;
  let busy = false;
  let writesAfter = 0;
  const added = new Map<string, DriveFileMeta>();
  let refreshAt = 0;
  let previous = "";
  const retries = new Map<string, number>();
  async function sync() {
    if (busy || stop.signal.aborted) return;
    if (Date.now() < writesAfter) {
      if (requested) schedule();
      return;
    }
    busy = true;
    try {
      await reconcile();
    } catch (error) {
      writesAfter = Date.now() + 15_000;
      nextSync = 0;
      throw error;
    } finally {
      busy = false;
      if (requested && !stop.signal.aborted) schedule();
    }
  }
  async function reconcile() {
    const files = (await new WatchedFiles(ctx).list()).map(({ id }) => id);
    const key = JSON.stringify(files);
    if (!requested && key === previous && Date.now() < nextSync) return;
    const drive = source(ctx.profileHome);
    if (!drive) throw new Error("No Drive sign-in for event subscriptions");
    for (const [id, until] of retries) if (until <= Date.now()) retries.delete(id);
    requested = false;
    if (!discovery || Date.now() >= refreshAt) {
      refreshAt = Date.now() + 15 * 60_000;
      discovery = await discover(drive);
      if (discovery.failure) refreshAt = Date.now() + 60_000;
    }
    for (const file of added.values()) {
      if (!file.driveId || !discovery.targets.has(DRIVE + file.driveId)) discovery.targets.set(FILE + file.id, file.mimeType === FOLDER_MIME);
    }
    added.clear();
    const more = await syncSubscriptions(drive, topic, files, deadline(), {
      retries, discovery, writing: () => { writesAfter = Date.now() + 15_000; },
    });
    previous = key;
    nextSync = more ? 0 : refreshAt;
  }
  let queued: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (busy || queued || stop.signal.aborted) return;
    queued = setTimeout(() => {
      queued = undefined;
      void sync().catch((error) => console.error("comment watch: subscription sync failed", error));
    }, Math.max(0, writesAfter - Date.now()));
  }
  function changed(file?: DriveFileMeta) {
    if (file && (discovery?.targets.has(FILE + file.id) || (file.driveId && discovery?.targets.has(DRIVE + file.driveId)))) return;
    if (file) added.set(file.id, file);
    else refreshAt = 0;
    requested = true;
    schedule();
  }
  schedule();
  ctx.every(15_000, sync);
  ctx.every(1_000, async () => {
    if (Date.now() < retryAt) return;
    try {
      await receive(ctx, source, subscriber, queue, deadline());
    } catch (error) {
      if (stop.signal.aborted) return;
      retryAt = Date.now() + 30_000;
      throw error;
    }
  });
  return { changed, stop: () => { stop.abort(); clearTimeout(queued); } };
}
