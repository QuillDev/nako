import { googleBackendFor, type ModuleContext, RealGoogleBackend } from "../api.ts";
import { checkFiles, type CommentSource, WatchedFiles } from "./watch.ts";

const TYPES = ["google.workspace.drive.comment.v3.created", "google.workspace.drive.reply.v3.created"];
const FILE = "//drive.googleapis.com/files/";
const DAY = 86_400_000;
type Client = Pick<RealGoogleBackend, "eventRequest">;
type Subscription = {
  name: string;
  targetResource: string;
  notificationEndpoint: { pubsubTopic: string };
  eventTypes: string[];
  expireTime: string;
  state: string;
};
type Page = { subscriptions?: Subscription[]; nextPageToken?: string };
type Delivery = { ackId: string; message: { attributes?: Record<string, string>; data?: string } };

/** The watch list is the durable desired state. Re-read Google's state after restarts and uncertain writes. */
export async function syncSubscriptions(client: Client, topic: string, files: string[], signal: AbortSignal) {
  const desired = new Set(files.map((id) => FILE + id));
  const query = new URLSearchParams({ filter: `event_types:"${TYPES[0]}"` });
  const current: Subscription[] = [];
  for (;;) {
    const page = await client.eventRequest<Page>("workspaceevents", `subscriptions?${query}`, signal);
    for (const sub of page.subscriptions ?? []) {
      if (sub.notificationEndpoint.pubsubTopic === topic && sub.targetResource.startsWith(FILE)
        && sub.eventTypes.length === TYPES.length && TYPES.every((type) => sub.eventTypes.includes(type))) current.push(sub);
    }
    if (!page.nextPageToken) break;
    query.set("pageToken", page.nextPageToken);
  }

  async function change(method: string, path: string, body?: unknown) {
    const operation = await client.eventRequest<{ error?: { message: string } }>("workspaceevents", path, signal, method, body);
    if (operation.error) throw new Error(operation.error.message);
  }
  const changes: Promise<void>[] = [];
  for (const sub of current) {
    if (!desired.delete(sub.targetResource)) changes.push(change("DELETE", sub.name));
    else if (sub.state === "SUSPENDED") changes.push(change("POST", `${sub.name}:reactivate`, {}));
    else if (Date.parse(sub.expireTime) < Date.now() + DAY) changes.push(change("PATCH", `${sub.name}?updateMask=ttl`, { ttl: "0s" }));
  }
  for (const targetResource of desired) {
    changes.push(change("POST", "subscriptions", { targetResource, eventTypes: TYPES, notificationEndpoint: { pubsubTopic: topic }, payloadOptions: { includeResource: false } }));
  }
  const failed = (await Promise.allSettled(changes)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

function fileId({ message }: Delivery): string | undefined {
  const type = message.attributes?.["ce-type"];
  if (!type || !TYPES.includes(type) || !message.data) return;
  try {
    const data = JSON.parse(Buffer.from(message.data, "base64").toString("utf8"));
    const item = type === TYPES[0] ? data.comment : data.reply;
    return item?.file_id ?? item?.fileId;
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

/** A dedicated topic and same-named pull subscription per profile. No public HTTP endpoint. */
export function listen(ctx: ModuleContext, source: CommentSource, topic: string) {
  const queue = topic.replace("/topics/", "/subscriptions/");
  const subscriber = new RealGoogleBackend(ctx.profileHome, "drive-events");
  const stop = new AbortController();
  const deadline = () => AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]);
  let retryAt = 0;
  let nextSync = 0;
  let previous = "";
  async function sync() {
    const files = (await new WatchedFiles(ctx).list()).map(({ id }) => id);
    const key = JSON.stringify(files);
    if (key === previous && Date.now() < nextSync) return;
    const drive = googleBackendFor(ctx.profileHome);
    if (!drive) throw new Error("No Drive sign-in for event subscriptions");
    await syncSubscriptions(drive, topic, files, deadline());
    previous = key;
    nextSync = Date.now() + 15 * 60_000;
  }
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
  return { stop: () => stop.abort() };
}
