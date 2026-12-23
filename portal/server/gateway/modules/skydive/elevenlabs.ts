const endpoint = "wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input";
const model = "eleven_v4_turbo";
const settings = { stability: 0.5, similarity_boost: 0.88, use_speaker_boost: false };
const stalled = 1000; // First audio normally takes 120 ms, and under 600 ms at worst.
const retryAfter = 30_000;

export type LiveVoice = { key: string; voice: string; delivery: string; url?: string };

/** One warm connection per call, so a sentence doesn't wait for a handshake. */
export function elevenLabs({ key, voice, delivery, url = endpoint }: LiveVoice, audio: (pcm: Buffer) => void, lost: (unsaid: string[]) => void) {
  let socket: WebSocket | undefined;
  let outbox: string[] = [];
  let pending: { text: string; heard: boolean }[] = [];
  let retryAt = 0;
  let turns = 0;
  let timer: Timer | undefined;
  const alive = setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ keep_alive: true }));
  }, 10_000).unref();

  function drop() {
    clearTimeout(timer);
    const old = socket;
    socket = undefined;
    outbox = [];
    pending = [];
    turns = 0;
    old?.close();
  }

  function fail() {
    // A sentence that already started is never said again.
    const unsaid = pending.filter(line => !line.heard).map(line => line.text);
    drop();
    retryAt = performance.now() + retryAfter;
    lost(unsaid);
  }

  function watch() {
    clearTimeout(timer);
    if (pending.length) timer = setTimeout(fail, stalled);
  }

  function receive(data: unknown) {
    const message = JSON.parse(String(data));
    if (message.error) return fail();
    const [line] = pending;
    if (message.audio && line) {
      line.heard = true;
      audio(Buffer.from(message.audio, "base64"));
    }
    if (message.is_final_audio_for_turn) pending.shift();
    watch();
  }

  function connect() {
    const next = new WebSocket(`${url}?model_id=${model}&output_format=pcm_48000`);
    let opened = 0;
    socket = next;
    next.addEventListener("open", () => {
      if (socket !== next) return;
      opened = performance.now();
      next.send(JSON.stringify({ xi_api_key: key, voices: [voice], voice_settings: settings }));
      for (const line of outbox.splice(0)) next.send(line);
    });
    // An interruption replaces the socket, so late audio from the old reply stops here.
    next.addEventListener("message", event => { if (socket === next) receive(event.data); });
    next.addEventListener("close", () => {
      if (socket !== next) return;
      // A connection refused or closed right away, as with a bad key, waits before the next try.
      if (pending.length || !opened || performance.now() - opened < 5000) return fail();
      drop();
      connect();
    });
  }
  connect();

  return {
    get ready() { return performance.now() >= retryAt; },
    say(text: string, first: boolean) {
      if (!socket) connect();
      const line = JSON.stringify({
        inputs: [{ text: `${first && delivery ? `[${delivery}] ` : ""}${text} `, voice_id: voice, new_turn: first && turns++ > 0 }],
        flush: true,
      });
      pending.push({ text, heard: false });
      if (socket?.readyState === WebSocket.OPEN) socket.send(line);
      else outbox.push(line);
      if (pending.length === 1) watch();
    },
    cancel() {
      if (!pending.length) return;
      drop();
      connect();
    },
    close() {
      clearInterval(alive);
      drop();
    },
  };
}
