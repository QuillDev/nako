import type { ModuleContext } from "../api.ts";
import { ownerMessage } from "./freefall.ts";

const frame = 960 * 2; // 20 ms at 48 kHz, mono signed PCM16
const draftPause = 8; // Start transcribing here, before we know the owner is done.
const piecePause = 20;
const pieceFrames = 200;
const pause = 28;
const longPause = 40; // Transcribing a longer clip takes at least this long anyway.
const longVoiced = 100;
const unfinishedPause = 75;
const maxHeld = 3000; // Messages stop at 4,000 characters.
const maxFrames = 1000;
const maxWorking = 4; // Portal takes 8 waiting clips, shared with dictation.
const floorStep = 50; // 1 s sub-window; two sub-windows track a 2 s noise floor
const tooLong = "Speech was too long. Try again.";

// Speech that stops here is probably a pause for thought.
function unfinished(text: string) {
  return /(?:\.\.\.|[…,:;–—-])$/.test(text) ||
    /\b(?:and|but|or|because|if|then|the|a|an|my|your|um|uh)$/i.test(text.replace(/[.?!]+$/, ""));
}

// Hex takes 16 kHz mono WAV. Average each group of three samples as we downsample.
function wav(frames: Buffer[]) {
  const data = Buffer.concat(frames);
  const bytes = data.length / 3;
  const audio = Buffer.alloc(44 + bytes);
  audio.write("RIFF");
  audio.writeUInt32LE(36 + bytes, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(bytes, 40);
  for (let i = 0; i < data.length; i += 6) {
    audio.writeInt16LE(Math.round((data.readInt16LE(i) + data.readInt16LE(i + 2) + data.readInt16LE(i + 4)) / 3), 44 + i / 3);
  }
  return audio;
}

function frameRms(chunk: Buffer) {
  let power = 0;
  for (let i = 0; i < frame; i += 2) power += chunk.readInt16LE(i) ** 2;
  return Math.sqrt(power / (frame / 2));
}

export class GuidedCall {
  notice = "";
  private tail = Buffer.alloc(0);
  private frames: Buffer[] = [];
  private voiced = 0;
  private quiet = 0;
  private peak = 0;
  private noise = 100;
  private floorPrev = Infinity;
  private floorCur = Infinity;
  private floorCount = 0;
  private discarding = false;
  private drainOnIdle = false;
  private generation = 0;
  private working = 0; // Pieces being transcribed, sent in the order they were spoken.
  private last = Promise.resolve();
  private draft?: Promise<string>;
  private drafting = false;
  private faint = 0;
  private still = 0;
  private held = ""; // Transcribed, but the owner may still be mid-thought.
  private silence = 0;
  private muted = false;

  get busy() {
    return this.working || !!this.held || this.voiced >= 4;
  }

  constructor(private ctx: Pick<ModuleContext, "transcribe">, private call: {
    submit(text: string): void;
    onStart(): void;
    onSpeech(): void;
    onIdle?(): void;
  }) {}

  // Typed instructions, takeover and hangup invalidate outstanding speech.
  reset() {
    this.generation++;
    this.tail = Buffer.alloc(0);
    this.frames = [];
    this.draft = undefined;
    this.held = "";
    this.voiced = this.quiet = this.peak = this.silence = 0;
    this.floorPrev = this.floorCur = Infinity;
    this.floorCount = 0;
    this.notice = "";
    this.discarding = false;
    this.drainOnIdle = false;
  }

  // Muting flushes buffered or in-flight speech instead of dropping what Dive already heard.
  flushMute() {
    this.muted = true;
    this.tail = Buffer.alloc(0);
    if (this.discarding) {
      this.discarding = false;
      this.quiet = 0;
      if (this.notice === tooLong) this.notice = "";
      return;
    }
    if (this.voiced >= 4) {
      if (this.working) this.drainOnIdle = true;
      else this.flush(true);
    } else {
      this.frames = [];
      this.voiced = this.quiet = this.peak = 0;
      if (!this.working && this.held) this.send();
      if (!this.working && !this.notice.startsWith("Couldn’t")) this.notice = "";
    }
  }

  private onsetThreshold() {
    return Math.max(350, this.noise * 2 + 150);
  }

  private holdThreshold() {
    return Math.max(250, this.noise * 1.6 + 100);
  }

  private trackNoise(rms: number, quiet: boolean) {
    if (quiet) this.noise += (rms - this.noise) * (rms < this.noise ? 0.06 : 0.04);
    if (rms < this.floorCur) this.floorCur = rms;
    if (++this.floorCount < floorStep) return;
    const prev = this.floorPrev;
    const cur = this.floorCur;
    this.floorPrev = cur;
    this.floorCur = Infinity;
    this.floorCount = 0;
    if (Number.isFinite(prev)) {
      const floor = Math.min(prev, cur);
      if (floor > this.noise) this.noise += (floor - this.noise) * 0.75;
    }
  }

  listen(pcm: string) {
    this.muted = false;
    if (!pcm) return;
    const bytes = Buffer.concat([this.tail, Buffer.from(pcm, "base64")]);
    let offset = 0;
    for (; offset + frame <= bytes.length; offset += frame) {
      this.capture(bytes.subarray(offset, offset + frame));
    }
    this.tail = bytes.subarray(offset);
  }

  private isSpeaking(rms: number) {
    return rms > (this.voiced ? this.holdThreshold() : this.onsetThreshold());
  }

  private dropCapture() {
    this.frames = this.frames.slice(-10);
    this.draft = undefined;
    this.voiced = this.quiet = this.peak = 0;
  }

  private discard(rms: number) {
    const speaking = rms > this.onsetThreshold();
    this.trackNoise(rms, !speaking);
    this.quiet = speaking ? 0 : this.quiet + 1;
    if (this.quiet < pause) return;
    this.discarding = false;
    this.quiet = 0;
    if (this.notice === tooLong) this.notice = "";
    if (!this.busy) this.call.onIdle?.();
  }

  private capture(chunk: Buffer) {
    const rms = frameRms(chunk);
    if (this.discarding) return this.discard(rms);
    const prevNoise = this.noise;
    this.trackNoise(rms, !this.isSpeaking(rms));
    if (this.noise > prevNoise && this.voiced && this.peak <= this.onsetThreshold()) {
      this.dropCapture();
      if (this.notice === "Listening…") this.notice = "";
      if (!this.busy) this.call.onIdle?.();
    }
    this.hear(chunk, rms);
    if (!this.voiced && this.frames.length > 10) this.frames = this.frames.slice(-10);
    // Never act on a truncated instruction or on its tail.
    if (this.frames.length >= maxFrames) {
      if (this.voiced < 4) this.dropCapture();
      else {
        this.reset();
        this.discarding = true;
        this.notice = tooLong;
      }
    }
    this.startDraft();
    this.flush();
    this.sendHeld();
  }

  private hear(chunk: Buffer, rms: number) {
    const speaking = this.isSpeaking(rms);
    if (speaking && this.voiced >= 4) this.resume();
    this.frames.push(chunk);
    this.silence++;
    if (!speaking) {
      this.quiet++;
      this.hearFaint(rms);
      if (this.voiced < 4 && this.quiet >= 4) this.voiced = this.peak = 0;
      return;
    }
    if (!this.voiced || this.quiet >= pause) this.call.onStart();
    this.voiced++;
    if (rms > this.peak) this.peak = rms;
    if (this.voiced === 4) this.call.onSpeech();
    this.quiet = this.faint = this.still = 0;
    if (this.voiced < 4) return;
    this.silence = 0;
    this.notice = "Listening…";
  }

  // A last word can trail off below the speech threshold. Redo a draft that missed it.
  private hearFaint(rms: number) {
    this.still++;
    if (rms <= this.noise * 1.5 + 40) return;
    this.still = 0;
    if (++this.faint >= 3) this.draft = undefined;
  }

  private startDraft() {
    if (this.voiced < 4 || this.still < draftPause || this.draft || this.drafting || this.working) return;
    this.draft = this.transcribe();
  }

  private sendHeld() {
    if (!this.held || this.working || this.voiced >= 4) return;
    if (this.silence < (unfinished(this.held) ? unfinishedPause : longPause)) return;
    this.send();
    if (!this.busy) this.call.onIdle?.();
  }

  private transcribe() {
    this.drafting = true;
    this.faint = 0;
    const draft = this.ctx.transcribe(wav(this.frames));
    void draft.catch(() => {}).finally(() => { this.drafting = false; });
    return draft;
  }

  // The owner kept talking. Keep a long clip's text so it isn't transcribed again, and redo a short one whole.
  private resume() {
    if (this.quiet >= piecePause && this.frames.length >= pieceFrames && this.working < maxWorking) this.finish(true);
    this.draft = undefined;
  }

  private flush(force = false) {
    if (this.voiced < 4 || this.working >= maxWorking) return;
    if (force || this.quiet >= (this.held || this.voiced >= longVoiced ? longPause : pause)) this.finish();
  }

  private finish(more = false) {
    const text = this.draft ?? this.transcribe();
    this.draft = undefined;
    this.frames = more ? this.frames.slice(-10) : [];
    this.voiced = this.quiet = this.peak = 0;
    this.drainOnIdle = false;
    this.working++;
    const generation = this.generation;
    this.notice = "Transcribing…";
    text.catch(() => {}); // Handled in turn below.
    this.last = this.last.then(() => this.decide(text, generation, more)).catch(() => {
      if (this.generation === generation) {
        this.reset();
        this.notice = "Couldn’t process speech. Check dictation in Settings → Models or type instead.";
      }
    }).finally(() => {
      this.working--;
      this.flush(this.drainOnIdle);
      if (!this.busy) this.call.onIdle?.();
    });
  }

  private async decide(text: Promise<string>, generation: number, more: boolean) {
    const line = (await text).trim();
    if (generation !== this.generation) return;
    this.notice = this.voiced >= 4 ? "Listening…" : line || this.held ? "" : "Didn’t catch that.";
    if (line) this.held = this.held ? `${this.held} ${line}` : line;
    if (!this.held) return;
    // No more audio comes while muted, so don't wait for the rest.
    if ((this.muted && this.voiced < 4 && this.working === 1) || (line && !more && !unfinished(this.held)) || this.held.length > maxHeld) this.send();
  }

  private send() {
    const text = this.held;
    this.held = "";
    try {
      this.call.submit(ownerMessage(text));
    } catch {
      this.notice = "Give a plain message.";
    }
  }
}
