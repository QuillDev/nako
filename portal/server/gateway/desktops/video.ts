// Waymote v2: each binary message carries one Annex B access unit after a
// 40-byte header. Never resume on a delta frame after dropping its references.
export class DesktopVideo {
  readonly #socket: WebSocket;
  readonly #queue: Buffer[] = [];
  #starting = true;
  #canRequest = false;
  #waiting = true;
  #generation: number | undefined;
  #wake?: () => void;
  #closed = false;

  constructor(port: number) {
    const socket = this.#socket = new WebSocket(`ws://127.0.0.1:${port}/stream`);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("close", () => this.close());
    socket.addEventListener("error", () => this.close());
    socket.addEventListener("message", ({ data }) => {
      if (this.#closed) return;
      if (typeof data === "string") return this.#configure(data);
      this.#accept(Buffer.from(data as ArrayBuffer));
    });
  }

  #configure(data: string) {
    try {
      const config = JSON.parse(data);
      if (config.type !== "video-config") return;
      if (config.version !== 2 || !config.codec?.startsWith("avc1.")) return this.close();
      this.#canRequest = config.keyframeRequests === true;
      if (this.#canRequest) this.#socket.send('{"type":"keyframe-requests"}');
    } catch {
      this.close();
    }
  }

  #accept(packet: Buffer) {
    if (packet.length <= 40 || packet.length > 4 * 1024 * 1024 + 40 || packet[0] !== 2 || packet[1] !== 1) return this.close();
    const generation = packet.readUInt32LE(20);
    const flags = packet[2]!;
    const key = Boolean(flags & 1);
    if (key || generation !== this.#generation || (flags & 2) || this.#queue.length >= 6) {
      this.#generation = generation;
      this.#queue.length = 0;
      this.#waiting = true;
      if (!key && this.#canRequest) this.#socket.send('{"type":"keyframe"}');
    }
    if (this.#waiting && !key) return;
    this.#waiting = false;
    this.#queue.push(packet.subarray(40));
    this.#wake?.();
  }

  async next() {
    // On connect Waymote replays the entire group since the last keyframe.
    // Let that burst hit the queue limit *before* forwarding stale pictures.
    if (this.#starting) {
      await this.#waitForFrame();
      await Bun.sleep(20);
      this.#starting = false;
    }
    await this.#waitForFrame();
    const frame = this.#queue.shift();
    if (!frame) throw new Error("Desktop video unavailable");
    return frame.toString("base64");
  }

  async #waitForFrame() {
    if (this.#queue.length || this.#closed) return;
    const refresh = setTimeout(() => {
      if (this.#canRequest && this.#socket.readyState === WebSocket.OPEN) this.#socket.send('{"type":"keyframe"}');
    }, 2000);
    const timeout = setTimeout(() => this.close(), 5000);
    await new Promise<void>(resolve => { this.#wake = resolve; });
    this.#wake = undefined;
    clearTimeout(refresh);
    clearTimeout(timeout);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue.length = 0;
    this.#wake?.();
    this.#socket.close();
  }
}
