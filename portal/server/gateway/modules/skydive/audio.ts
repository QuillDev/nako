import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { bargeIn } from "./barge-in.ts";
import { elevenLabs, type LiveVoice } from "./elevenlabs.ts";

const frame = 960 * 2; // Freefall reads 20 ms of mono 48 kHz s16le at a time.
const capacity = 350 * 48 * 2;

const pacat = `#!/bin/sh
for arg do
  case "$arg" in
    --record) exec /usr/bin/cat < "$HOME/mic" ;;
  esac
done
exit 1
`;

function append(queue: Buffer, chunk: Buffer) {
  const bytes = Buffer.concat([queue, chunk]);
  // Drop old samples in pairs. A split playback sample waits for its high byte.
  return bytes.subarray(Math.max(0, bytes.length - bytes.length % 2 - capacity));
}

// Only complete sentences. The rest may still be on its way.
function sentences(text: string) {
  return /^[\s\S]*[.!?…]["'”’)]*\s/.exec(text)?.[0] ?? "";
}

// Square brackets would direct the voice instead of being read.
function speakable(text: string) {
  return text.replace(/^\s*(?:MEDIA|SECRET):.*|<signoff>.*|https?:\/\/\S+/gi, " ").replace(/[^\p{L}\p{M}\p{N}\s.,!?…:;'’"“”%$€£&+/@()–—-]/gu, " ")
    .replace(/\s+/g, " ").trim();
}

/** What Nako is saying now. A reply that is still being written grows `line`. */
type Utterance = { source?: object; line: string; said: number; started: boolean; done: boolean; cut: boolean; at: number; local: boolean };

// Playback belongs to the call, not the remote driver. It survives private takeovers.
export function nakoVoice(failed: () => void, live?: LiveVoice) {
  let playback = Buffer.alloc(0);
  let speech: ChildProcess | undefined;
  let waiting: string[] = [];
  let now: Utterance | undefined;
  let playedUntil = 0;
  let polled = performance.now();
  let gap = 60;
  const ear = bargeIn();
  let audible = false; // Whether any of the current line has gone out.

  function play(chunk: Buffer) { playback = Buffer.concat([playback, chunk]); }

  function sayLocally(line?: string) {
    if (line) waiting.push(line);
    if (speech || !waiting.length) return;
    // Only plain text inside the filter. No quotes, escapes or filter syntax.
    const text = waiting.shift()!.replace(/[^a-zA-Z0-9 .!?-]/g, " ").replace(/ +/g, " ").trim();
    if (!text) return sayLocally();
    const binary = Bun.which("ffmpeg", { PATH: "/usr/bin" }) ?? Bun.which("ffmpeg");
    if (!binary) return failed();
    const child = spawn(binary, ["-nostdin", "-v", "error", "-filter_complex_script", "pipe:0", "-f", "s16le", "-"], {
      env: {}, cwd: "/", stdio: ["pipe", "pipe", "ignore"],
    });
    speech = child;
    child.stdout.on("data", (chunk: Buffer) => { if (speech === child) play(chunk); });
    child.on("error", () => { if (speech === child) failed(); });
    child.once("close", code => {
      if (speech !== child) return;
      speech = undefined;
      if (code !== 0) failed();
      sayLocally();
    });
    child.stdin.on("error", () => { if (speech === child) failed(); });
    child.stdin.end(`flite=text='${text}':voice=slt,aresample=48000`);
  }

  const stream = live && elevenLabs(live, play, unsaid => {
    console.warn("Dive is using the built-in voice. ElevenLabs didn’t answer.");
    if (now) now.local = true;
    for (const line of unsaid) sayLocally(line);
  });

  function silence() {
    stream?.cancel();
    speech?.kill();
    speech = undefined;
    waiting = [];
    playback = Buffer.alloc(0);
    playedUntil = 0;
  }

  function begin(line: string, source?: object) {
    audible = false;
    return now = { source, line, said: 0, started: false, done: false, cut: false, at: performance.now(), local: !stream?.ready };
  }

  function say(utterance: Utterance, part: string) {
    utterance.said += part.length;
    const text = speakable(part);
    if (!text || utterance.cut) return;
    if (utterance.local) sayLocally(text);
    else stream!.say(text, !utterance.started);
    utterance.started = true;
  }

  function interrupt() {
    if (now) now.cut = true;
    silence();
  }

  return {
    interrupt,
    /** The owner's mic. Goes quiet as soon as they talk over her. The end of what they said before a reply doesn't cancel it. */
    hear(pcm?: string) {
      if (pcm === undefined) ear.mute();
      else if (ear.heard(Buffer.from(pcm, "base64")) && audible) interrupt();
    },
    /** The first line of a reply so far. Says each sentence once it is complete. */
    draft(line: string, source: object, ended: boolean) {
      if (!line) return;
      const same = now && !now.done && now.source === source && line.startsWith(now.line);
      const utterance = same ? now! : begin(line, source);
      utterance.line = line;
      const rest = line.slice(utterance.said);
      say(utterance, sentences(ended ? `${rest} ` : rest));
    },
    /** A whole line. Finishes its draft, or replaces what is playing. */
    speak(line: string) {
      const recent = now?.done && now.line === line && performance.now() - now.at < 4000;
      if (recent) return;
      let utterance = now;
      if (!utterance || utterance.done || !line.startsWith(utterance.line)) {
        silence();
        utterance = begin(line);
      }
      utterance.line = line;
      utterance.done = true;
      utterance.at = performance.now();
      say(utterance, line.slice(utterance.said));
    },
    close() {
      silence();
      stream?.close();
    },
    /** Speech arrives faster than it plays. Hand out just enough to last until the next poll. */
    read() {
      const time = performance.now();
      gap = Math.max(time - polled, gap * 0.9);
      polled = time;
      // A viewer that stopped polling, like a hidden window, misses speech instead of delaying it.
      if (playedUntil && time - playedUntil > 1000) playback = playback.subarray(Math.min(playback.length, Math.floor((time - playedUntil) * 48) * 2));
      playedUntil = Math.max(playedUntil, time);
      const ahead = Math.min(Math.max(gap * 2, 120), 300);
      const samples = Math.max(0, Math.floor((time + ahead - playedUntil) * 48));
      const end = Math.min(samples * 2, playback.length - playback.length % 2);
      const audio = playback.toString("base64", 0, end);
      if (end) {
        audible = true;
        ear.played(playback.subarray(0, end), playedUntil - time);
      }
      playback = playback.subarray(end);
      playedUntil += end / 96;
      return audio;
    },
  };
}

export function voicePipes(home: string, failed: () => void) {
  const micPath = join(home, "mic");
  execFileSync("/usr/bin/mkfifo", ["-m", "600", micPath], { env: {}, stdio: "ignore", timeout: 2000 });
  writeFileSync(join(home, "pacat"), pacat, { mode: 0o700, flag: "wx" });

  let recorder: number | undefined;
  let closed = false;
  let pending = Buffer.alloc(0);
  const input = Buffer.alloc(frame);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (recorder !== undefined) closeSync(recorder);
  }

  function capture() {
    input.fill(0);
    pending.copy(input);
    pending = pending.subarray(frame);
    // Don't queue silence in the FIFO while Freefall is still starting.
    if (recorder === undefined) {
      try {
        recorder = openSync(micPath, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENXIO") return;
        throw error;
      }
    }
    writeSync(recorder, input); // Below PIPE_BUF, so writes are atomic.
  }

  function tick() {
    try {
      capture();
    } catch {
      close();
      failed();
      return;
    }
    // Anchor to the sample clock so timer jitter doesn't accumulate as latency.
    const now = performance.now();
    next = Math.max(next + 20, now);
    timer = setTimeout(tick, next - now).unref();
  }
  let next = performance.now() + 20;
  let timer = setTimeout(tick, 20).unref();

  return {
    close,
    exchange(mic?: string) {
      if (closed) return "";
      // Mute discards queued speech. A poll between capture frames does not.
      if (mic === undefined) pending = Buffer.alloc(0);
      else if (mic) pending = append(pending, Buffer.from(mic, "base64"));
      return "";
    },
  };
}
