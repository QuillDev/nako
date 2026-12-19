import { z } from "zod";
import { DesktopRequest, type DesktopInput, type DesktopReply, type SkydiveCommand, type SkydiveStatus } from "./request.ts";
import { type Desktop, type DesktopManager, waylandEnv } from "./manager.ts";
import { editableFocus } from "./focus.ts";
import { DesktopVideo } from "./video.ts";

// Only the loopback Portal link reads individual video packets.
const ViewerRequest = z.union([DesktopRequest, z.object({ action: z.literal("video"), ticket: z.string() })]);

export type DesktopLease = { desk: Desktop; signal: AbortSignal; capture: () => Promise<string> };
type Control = (lease: DesktopLease, command?: z.infer<typeof SkydiveCommand>) => z.infer<typeof SkydiveStatus> | undefined;
const controls = new Map<string, Control>();

export function registerSkydive(manager: DesktopManager, control: Control) {
  controls.set(manager.root, control);
  return () => controls.delete(manager.root);
}

// One Waymote control socket per open viewer, never one per click. Only the
// gateway resolves ports and display sockets. Losing the client releases input.
const viewers = new Map<string, Viewer>();
class Viewer {
  readonly lifetime = new AbortController();
  readonly ticket = crypto.randomUUID();
  readonly socket: WebSocket;
  readonly instance: string;
  readonly name: string;
  readonly root: string;
  sequence = 0;
  capturing = false;
  video?: DesktopVideo;
  timeout = setTimeout(() => this.close(), 3000);

  constructor(manager: DesktopManager, desk: Desktop) {
    this.instance = manager.viewerInstance(desk);
    this.name = desk.name;
    this.root = manager.root;
    this.socket = new WebSocket(`ws://127.0.0.1:${desk.viewerPort}/control`);
  }

  async acquire() {
    const socket = this.socket;
    await new Promise<void>((resolve, reject) => {
      const lost = () => {
        this.close();
        reject(new Error("Desktop control unavailable"));
      };
      socket.addEventListener("open", () => socket.send("acquire"));
      socket.addEventListener("close", lost);
      socket.addEventListener("error", lost);
      socket.addEventListener("message", ({ data }) => {
        if (typeof data !== "string") return;
        const message = JSON.parse(data);
        if (message.type !== "control-state") return;
        if (message.state === "active") {
          viewers.set(this.ticket, this);
          this.touch();
          resolve();
        } else if (message.state === "busy" || viewers.has(this.ticket)) {
          this.close();
          reject(new Error("Desktop is in use"));
        }
      });
    });
  }

  touch() {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.close(), 8000);
  }

  close() {
    clearTimeout(this.timeout);
    this.lifetime.abort();
    viewers.delete(this.ticket);
    this.video?.close();
    if (this.socket.readyState === WebSocket.OPEN) {
      this.send({ kind: "release" });
      this.socket.send("release");
    }
    this.socket.close();
  }

  // Waymote v2 control records: type, state, two little-endian arguments, sequence.
  send(event: z.infer<typeof DesktopInput>) {
    const sequence = ++this.sequence;
    if (event.kind === "text") {
      this.socket.send(JSON.stringify({ type: "text", action: "commit", text: event.value, sequence }));
      return;
    }
    const record = Buffer.alloc(16);
    record[0] = 2;
    record.writeUInt32LE(sequence, 12);
    switch (event.kind) {
      case "motion":
        record[1] = 1;
        record.writeUInt32LE(Math.min(65535, event.x), 4);
        record.writeUInt32LE(Math.min(65535, event.y), 8);
        break;
      case "button":
        record[1] = 2;
        record[2] = Number(event.down);
        record.writeUInt32LE(event.right ? 0x111 : 0x110, 4);
        break;
      case "scroll":
        record[1] = 3;
        record.writeFloatLE(Math.max(-4096, Math.min(4096, event.dx)), 4);
        record.writeFloatLE(Math.max(-4096, Math.min(4096, event.dy)), 8);
        break;
      case "key":
        if (event.code > 0x2ff) throw new Error("Invalid desktop key");
        record[1] = 4;
        record[2] = Number(event.down);
        record.writeUInt32LE(event.code, 4);
        break;
      case "release":
        record[1] = 5;
        break;
    }
    this.socket.send(record);
  }
}

async function frame(desk: Desktop, prefix: string, previous: string) {
  const env = { ...process.env, ...waylandEnv(desk, prefix) };
  const maxBuffer = 32 * 1024 * 1024;
  const proc = Bun.spawn(["grim", "-c", "-t", "png", "-l", "0", "-"], {
    env, stdout: "pipe", stderr: "ignore", timeout: 2000, killSignal: "SIGKILL", maxBuffer,
  });
  const [bytes, code] = await Promise.all([Bun.readableStreamToBytes(proc.stdout), proc.exited]);
  if (code || !bytes.length || bytes.length > maxBuffer) throw new Error("Desktop capture unavailable");
  const hash = Bun.hash(bytes).toString(16);
  if (previous === hash) return { hash };
  const image = new Bun.Image(bytes);
  const { width, height } = await image.metadata();
  if (width > 1920 || height > 1920) image.resize(1920, 1920, { fit: "inside" });
  const jpeg = await image.jpeg({ quality: 85 }).buffer();
  return { hash, jpeg: jpeg.toString("base64") };
}

export async function viewDesktop(manager: DesktopManager, name: string, value: unknown): Promise<z.infer<typeof DesktopReply> & { video?: string }> {
  const request = ViewerRequest.parse(value);
  const current = (instance: string) => {
    const desk = manager.read(name);
    if (!desk || manager.viewerInstance(desk) !== instance) throw new Error("Desktop changed or closed");
    return desk;
  };
  const status = (viewer: Viewer, desk: Desktop, command?: z.infer<typeof SkydiveCommand>) => {
    const signal = viewer.lifetime.signal;
    const capture = async () => {
      signal.throwIfAborted();
      const { jpeg } = await frame(current(viewer.instance), manager.prefix, "");
      signal.throwIfAborted();
      current(viewer.instance);
      return jpeg!;
    };
    const skydive = controls.get(manager.root)?.({ desk, signal, capture }, command);
    return skydive ? { skydive } : {};
  };
  if (request.action === "open") {
    const desk = current(request.instance);
    if ((await manager.status(desk)).state !== "running") throw new Error("Desktop is not running");
    const viewer = new Viewer(manager, current(request.instance));
    await viewer.acquire();
    return { ticket: viewer.ticket, stream: true, ...status(viewer, desk) };
  }
  const { ticket } = request;
  const viewer = viewers.get(ticket);
  if (!viewer || viewer.root !== manager.root || viewer.name !== name) throw new Error("Desktop viewer expired");
  if (request.action === "close") {
    viewer.close();
    return { ticket };
  }
  try {
    const desk = current(viewer.instance);
    if (request.action !== "video") viewer.touch();
    if (request.action === "input") {
      if (request.events.length > 256) throw new Error("Too many desktop events");
      for (const event of request.events) viewer.send(event);
      const reply = { ticket, ...status(viewer, desk, request.skydive) };
      if (request.checkFocus && request.events.some(e => e.kind === "button" && !e.right && !e.down)) {
        const editable = await editableFocus(desk.cdpPort);
        return { ...reply, editable };
      }
      return reply;
    }
    if (viewer.capturing) throw new Error("Desktop capture already in progress");
    viewer.capturing = true;
    let data;
    if (request.action === "video") {
      viewer.video ??= new DesktopVideo(desk.viewerPort);
      data = { video: await viewer.video.next() };
    } else {
      data = await frame(desk, manager.prefix, request.previous);
    }
    viewer.capturing = false;
    current(viewer.instance);
    if (!viewers.has(ticket)) throw new Error("Desktop viewer closed");
    return { ticket, ...data };
  } catch (error) {
    viewer.close();
    throw error;
  }
}
