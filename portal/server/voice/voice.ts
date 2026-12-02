/** Reading replies aloud, as the Python portal's voice.py does it: each profile's voice providers,
 * which one is on, and the clips they made. Settings live in the store's meta (`voice:<profile>`),
 * API keys come from `secretOf`, and each clip sits under `<clips>/<hash>.mp3` with its word timings
 * beside it in `<hash>.json`. Provider HTTP goes through `http` (fetch by default). */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loads, loadsBody, PyValueError } from "../pyjson.ts";
import { isDict, PyFloat, pyContains, pyEq, pyGet, pyItem, pyIter, pyJson, pyParse, pyRepr, pyStr, pyTruthy, pyTypeName } from "../store/python.ts";
import type { Store } from "../store/store.ts";
import { BOL, END, EOL, NOT_S, S, S_NO_NEWLINE, WORD_CLASS, ci, isSpace, pyLen, pySlice, pyStrip, squash } from "../transcript/py.ts";
import { withoutSignOffForSpeech } from "../transcript/signoff.ts";
import { DIGITS } from "../transcript/unicode-tables.ts";

/** What a provider may be asked for in one request; longer replies go in pieces and are joined. */
export const PIECE_CHARS = 4500;
/** Longest reply read aloud, so one click can't spend a month of credits. */
export const MAX_CHARS = 20000;
/** Playback speeds on offer. The player speeds the clip up, so it costs nothing and keeps the pitch. */
export const SPEEDS = [1.0, 1.25, 1.5, 2.0, 2.5, 3.0];
const CLIP = new RegExp(`^[0-9a-f]{64}${END}`, "u");
const SECRET_NAME = new RegExp(`^[A-Za-z_][A-Za-z0-9_]{0,63}${END}`, "u");
/** aiohttp.ClientTimeout(total=120): a provider call that takes longer fails the request. */
export const TIMEOUT_MS = 120_000;

/** A Python error that isn't a ValueError (TypeError, KeyError, AttributeError, a timeout): the request fails with a 500. */
export class VoiceCrash extends Error {}
const crash = (message: string): never => {
  throw new VoiceCrash(message);
};
const fail = (message: string): never => {
  throw new PyValueError(message);
};

export type Http = (url: string, init: RequestInit) => Promise<Response>;
export type SecretOf = (name: unknown) => Promise<unknown>;
type Option = { value: unknown; label: unknown };

// aiohttp's ClientResponse.json(): the content type must be JSON, an empty body is None, the text is
// decoded (UTF-8) and json.loads'd. A body that isn't JSON is a JSONDecodeError (a ValueError).
class ContentTypeError extends VoiceCrash {}
class JsonDecodeError extends PyValueError {}
const JSON_TYPE = new RegExp(`^application/(?:[${WORD_CLASS}.+-]+?\\+)?json`, "u");
const ASCII_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c]);

async function responseJson(response: Response): Promise<unknown> {
  if (!JSON_TYPE.test((response.headers.get("content-type") ?? "").toLowerCase())) {
    throw new ContentTypeError("Attempt to decode JSON with unexpected mimetype");
  }
  const body = new Uint8Array(await response.arrayBuffer());
  let start = 0, end = body.length;
  while (start < end && ASCII_SPACE.has(body[start]!)) start++;
  while (end > start && ASCII_SPACE.has(body[end - 1]!)) end--;
  if (start === end) return null;
  const stripped = body.subarray(start, end);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stripped);
  } catch {
    // Python's UnicodeDecodeError, with its message.
    loadsBody(stripped, null);
    throw new Error("unreachable");
  }
  try {
    loads(text);
  } catch (error) {
    if (error instanceof PyValueError) throw new JsonDecodeError(error.message);
    throw error;
  }
  return pyParse(text);
}

const get = (value: unknown, key: string, fallback: unknown = null) =>
  isDict(value) ? pyGet(value, key, fallback) : crash(`'${pyTypeName(value)}' object has no attribute 'get'`);

async function providerError(label: string, response: Response) {
  let message: unknown;
  try {
    const detail = get(await responseJson(response), "detail");
    message = isDict(detail) ? pyGet(detail, "message") : detail;
  } catch (error) {
    if (!(error instanceof ContentTypeError || error instanceof JsonDecodeError || error instanceof VoiceCrash)) throw error;
    message = null;
  }
  if (response.status === 401) return `${label} didn't accept the API key`;
  return pyTruthy(message) ? `${label} said: ${pyStr(message)}` : `${label} answered ${response.status}`;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `base64.b64decode(text)`: characters outside the alphabet are skipped and decoding goes on past `=`. */
export function b64decode(text: unknown): Uint8Array {
  if (typeof text !== "string") return crash(`argument should be a bytes-like object or ASCII string, not '${pyTypeName(text)}'`);
  for (const ch of text) if (ch.codePointAt(0)! > 0x7f) fail("string argument should contain only ASCII characters");
  const out: number[] = [];
  let quad = 0, left = 0, pads = 0, data = 0;
  for (const ch of text) {
    if (ch === "=") {
      pads++;
      continue;
    }
    const value = B64.indexOf(ch);
    if (value < 0) continue;
    pads = 0;
    data++;
    if (quad === 0) left = value;
    else if (quad === 1) { out.push(((left << 2) | (value >> 4)) & 0xff); left = value & 0x0f; }
    else if (quad === 2) { out.push(((left << 4) | (value >> 2)) & 0xff); left = value & 0x03; }
    else out.push(((left << 6) | value) & 0xff);
    quad = (quad + 1) % 4;
  }
  if (quad === 1) fail(`Invalid base64-encoded string: number of data characters (${data}) cannot be 1 more than a multiple of 4`);
  if (quad > 1 && quad + pads < 4) fail("Incorrect padding");
  return Uint8Array.from(out);
}

class ElevenLabs {
  readonly label = "ElevenLabs";
  readonly secret = "ELEVENLABS_API_KEY";
  readonly model = "eleven_v3_conversational";
  base = "https://api.elevenlabs.io";

  private async call(http: Http, url: string, init: RequestInit) {
    return http(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  }

  private async get(http: Http, key: string, path: string) {
    const response = await this.call(http, this.base + path, { method: "GET", headers: { "xi-api-key": key } });
    if (response.status !== 200) fail(await providerError(this.label, response));
    return responseJson(response);
  }

  async models(http: Http, key: string): Promise<Option[]> {
    const rows = await this.get(http, key, "/v1/models");
    return pyIter(rows).filter(m => pyTruthy(get(m, "can_do_text_to_speech")))
      .map(m => ({ value: pyItem(m, "model_id"), label: pyTruthy(get(m, "name")) ? get(m, "name") : pyItem(m, "model_id") }));
  }

  async voices(http: Http, key: string): Promise<Option[]> {
    const rows = pyItem(await this.get(http, key, "/v2/voices?page_size=100"), "voices");
    return pyIter(rows).map(v => ({ value: pyItem(v, "voice_id"), label: pyTruthy(get(v, "name")) ? get(v, "name") : pyItem(v, "voice_id") }));
  }

  /** The MP3 bytes, and when each character of the text is said (start, end seconds). */
  async speak(http: Http, key: string, voice: unknown, model: unknown, text: string): Promise<[Uint8Array, unknown[][]]> {
    const url = `${this.base}/v1/text-to-speech/${pyStr(voice)}/with-timestamps?output_format=mp3_44100_128`;
    const body = pyJson(new Map<string, unknown>([["text", text], ["model_id", model]]));
    const response = await this.call(http, url, { method: "POST", body, headers: { "xi-api-key": key, "Content-Type": "application/json" } });
    if (response.status !== 200) fail(await providerError(this.label, response));
    const data = await responseJson(response);
    const timing = pyTruthy(get(data, "alignment")) ? get(data, "alignment") : new Map();
    const column = (name: string) => {
      const value = get(timing, name);
      return pyTruthy(value) ? pyIter(value) : [];
    };
    const [characters, starts, ends] = [column("characters"), column("character_start_times_seconds"), column("character_end_times_seconds")];
    const length = Math.min(characters.length, starts.length, ends.length);
    const chars = Array.from({ length }, (_, i) => [characters[i], starts[i], ends[i]]);
    return [b64decode(pyItem(data, "audio_base64")), chars];
  }
}

const DIGIT = `[${DIGITS.map(([c]) => `\\u{${c.toString(16)}}`).join("")}]`;
const FENCE = new RegExp(`\`\`\`[\\s\\S]*?(?:\`\`\`|${END})`, "gu");
const TAG_LINE = new RegExp(`${BOL}${S_NO_NEWLINE}*(?:${ci("MEDIA")}|${ci("SECRET")}):[^\\n]*${EOL}`, "gu");
const TABLE_LINE = new RegExp(`${BOL}${S_NO_NEWLINE}*\\|[^\\n]*${EOL}`, "gu");
const LINK = /!?\[([^\]]*)\]\([^)]*\)/gu;
const URL_TEXT = new RegExp(`<?https?:\\/\\/${NOT_S}+?>?(?=${S}|\\)|[.,;:!?](?:${S}|${END})|${END})`, "gu");
const HEADING = new RegExp(`${BOL}${S_NO_NEWLINE}*#{1,6}${S_NO_NEWLINE}+`, "gu");
const BULLET = new RegExp(`${BOL}${S_NO_NEWLINE}*(?:[-*+]|${DIGIT}+[.)])${S_NO_NEWLINE}+`, "gu");
const MARKS = /[*_~`>]+/gu;
const PARAGRAPH_BREAK = new RegExp(`\\n${S}*\\n`, "u");

/** A reply as it should sound: no code, tables, links, file tags or markdown marks. */
export function speakable(text: string): string {
  let out = withoutSignOffForSpeech(text);
  out = out.replace(FENCE, " ").replace(TAG_LINE, "").replace(TABLE_LINE, "").replace(LINK, "$1").replace(URL_TEXT, "")
    .replace(HEADING, "").replace(BULLET, "").replace(MARKS, "");
  return out.split(PARAGRAPH_BREAK).map(squash).filter(Boolean).join("\n\n");
}

const asNumber = (value: unknown): number => {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number.isFinite(Number(value)) ? Number(value) : crash("int too large to convert to float");
  return crash(`unsupported operand type(s) for +: '${pyTypeName(value)}' and 'float'`);
};

/** `round(x, 3)`: the nearest 3-decimal value, ties (exact binary halves) to even. */
export function round3(x: number): number {
  if (!Number.isFinite(x)) return x;
  const sixteenths = x * 16;
  if (Number.isInteger(sixteenths) && Math.abs(sixteenths) % 2 === 1) {
    const scaled = x * 1000, low = Math.floor(scaled);
    return (low % 2 === 0 ? low : low + 1) / 1000;
  }
  return Number(x.toFixed(3));
}

const isSpaceText = (text: unknown) =>
  typeof text === "string" ? text.length > 0 && Array.from(text).every(isSpace) : crash(`'${pyTypeName(text)}' object has no attribute 'isspace'`);

/** Characters with times grouped into words: [word, start, end], shifted by offset seconds. */
export function words(chars: unknown[][], offset = 0): Array<[string, PyFloat, PyFloat]> {
  const out: Array<[string, number, number]> = [];
  let current: [string, number, number] | null = null;
  for (const [char, start, end] of chars) {
    if (isSpaceText(char)) {
      current = null;
      continue;
    }
    if (current === null) {
      current = [char as string, asNumber(start) + offset, asNumber(end) + offset];
      out.push(current);
    } else {
      current[0] += char as string;
      current[2] = asNumber(end) + offset;
    }
  }
  return out.map(([w, a, b]) => [w, new PyFloat(round3(a)), new PyFloat(round3(b))]);
}

/** `max(values, default=0.0)` over the end times, the object itself (Python keeps the first of equals). */
function latest(values: unknown[]): number {
  if (!values.length) return 0;
  let best = values[0];
  for (const value of values.slice(1)) {
    if (asNumber(value) > asNumber(best)) best = value;
  }
  return asNumber(best);
}

const UNIT_BREAK = /(?<=\n\n)|(?<=[.!?]) /gu;

/** `re.split(r"(?<=\n\n)|(?<=[.!?]) ", text)`, empty matches (and one at the very end) included. */
function units(text: string): string[] {
  const out: string[] = [];
  let last = 0;
  for (const match of text.matchAll(UNIT_BREAK)) {
    out.push(text.slice(last, match.index));
    last = match.index + match[0].length;
  }
  out.push(text.slice(last));
  return out;
}

/** Text cut at paragraph, then sentence, then word breaks into pieces no longer than size. */
export function pieces(text: string, size = PIECE_CHARS): string[] {
  const out: string[] = [];
  let current = "";
  for (let unit of units(text)) {
    while (pyLen(unit) > size) {
      const head = Array.from(pySlice(unit, 0, size));
      const cut = head.includes(" ") ? head.lastIndexOf(" ") : size;
      out.push(pyStrip(pySlice(unit, 0, cut)));
      unit = pySlice(unit, cut);
    }
    if (current && pyLen(current) + pyLen(unit) > size) {
      out.push(pyStrip(current));
      current = "";
    }
    current += !current || current.endsWith("\n") ? unit : " " + unit;
  }
  if (pyStrip(current)) out.push(pyStrip(current));
  return out.filter(Boolean);
}

/** `float(value)` for a value decoded from JSON. */
export function pyFloatOf(value: unknown): number {
  if (typeof value === "string") return floatText(value);
  if (typeof value === "number" || typeof value === "boolean" || value instanceof PyFloat || typeof value === "bigint") {
    return typeof value === "bigint" && !Number.isFinite(Number(value)) ? crash("int too large to convert to float") : asNumber(value);
  }
  return crash(`float() argument must be a string or a real number, not '${pyTypeName(value)}'`);
}

const DIGIT_VALUES = new Map<number, number>(DIGITS.map(([c, d]) => [c, d]));
const FLOAT_TEXT = /^[+-]?(?:(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?|inf|infinity|nan)$/i;

/** `float(text)`: Unicode digits and spaces count, ASCII whitespace around, `_` only between digits. */
function floatText(text: string): number {
  const ascii = Array.from(text, ch => {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) return ch;
    if (isSpace(ch)) return " ";
    const digit = DIGIT_VALUES.get(code);
    return digit === undefined ? "?" : String(digit);
  }).join("").replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
  if (!FLOAT_TEXT.test(ascii)) {
    throw new PyValueError(`could not convert string to float: ${pyRepr(text)}`);
  }
  const plain = ascii.replaceAll("_", "").toLowerCase();
  const sign = plain.startsWith("-") ? -1 : 1, bare = plain.replace(/^[+-]/, "");
  if (bare === "inf" || bare === "infinity") return sign * Infinity;
  if (bare === "nan") return NaN;
  return Number(plain);
}

/** `json.loads` of a timing file: Python's error message, values kept as Python reads them. */
function readJson(text: string) {
  loads(text);
  return pyParse(text);
}

export type VoiceOptions = { http?: Http; uuidHex?: () => string; base?: string };

export class Voice {
  private readonly http: Http;
  private readonly uuidHex: () => string;
  private readonly kinds: Map<string, ElevenLabs>;

  constructor(readonly store: Store, readonly clips: string, options: VoiceOptions = {}) {
    this.http = options.http ?? ((url, init) => fetch(url, init));
    this.uuidHex = options.uuidHex ?? (() => randomUUID().replaceAll("-", ""));
    const eleven = new ElevenLabs();
    if (options.base !== undefined) eleven.base = options.base;
    this.kinds = new Map([["elevenlabs", eleven]]);
  }

  /** `KINDS[name]`: a list or dict is unhashable and any other miss is a KeyError, both 500s. */
  private kind(name: unknown): ElevenLabs {
    if (typeof name === "string" && this.kinds.has(name)) return this.kinds.get(name)!;
    return crash(`no voice provider kind ${pyStr(name)}`);
  }

  /** The profile on screen: voice settings are its own. */
  private profile(): unknown {
    const shown = this.store.meta("profile", null);
    return pyTruthy(shown) ? shown : "default";
  }

  settings(): { active: unknown; providers: unknown[]; speed: PyFloat } {
    const profile = this.profile();
    let saved = this.store.meta(`voice:${pyStr(profile)}`, null);
    // Settings saved before voice was per profile belong to the default profile.
    if (saved === null && pyEq(profile, "default")) saved = this.store.meta("voice", null);
    saved = pyTruthy(saved) ? saved : new Map();
    const providers = get(saved, "providers");
    const speed = get(saved, "speed");
    return {
      active: get(saved, "active"),
      providers: [...(pyTruthy(providers) ? pyIter(providers) : [])],
      speed: new PyFloat(pyFloatOf(pyTruthy(speed) ? speed : 1)),
    };
  }

  private save<T>(settings: T): T {
    this.store.setMeta(`voice:${pyStr(this.profile())}`, settings);
    return settings;
  }

  private provider(providerId: unknown) {
    for (const row of this.settings().providers) if (pyEq(pyItem(row, "id"), providerId)) return row;
    return fail("No such voice provider");
  }

  putProvider(body: unknown) {
    const raw = (key: string) => get(body, key);
    const kindName = pyStr(pyTruthy(raw("kind")) ? raw("kind") : "");
    if (!this.kinds.has(kindName)) fail("Unknown voice provider");
    const kind = this.kinds.get(kindName)!;
    const secret = pyStr(pyTruthy(raw("secret")) ? raw("secret") : kind.secret);
    if (!SECRET_NAME.test(secret)) fail("The key's secret name can only use letters, digits and _");
    const settings = this.settings();
    const providerId = pyStr(pyTruthy(raw("id")) ? raw("id") : "") || this.uuidHex().slice(0, 12);
    let old: unknown = null;
    for (const p of settings.providers) {
      if (pyEq(pyItem(p, "id"), providerId)) {
        old = p;
        break;
      }
    }
    if (pyTruthy(raw("id")) && old === null) fail("No such voice provider");
    const was = (key: string) => (old === null ? null : get(old, key));
    const kept = (key: string) => (pyContains(body, key) ? pyStr(raw(key)) : pyStr(pyTruthy(was(key)) ? was(key) : ""));
    const model = pyTruthy(raw("model")) ? raw("model") : pyTruthy(was("model")) ? was("model") : kind.model;
    const row = { id: providerId, kind: kindName, secret, model: pyStr(model), voice: kept("voice"), voice_name: kept("voice_name") };
    settings.providers = settings.providers.map(p => (pyEq(pyItem(p, "id"), providerId) ? row : p));
    if (old === null) settings.providers.push(row);
    if (settings.active === null) settings.active = providerId;
    return this.save(settings);
  }

  removeProvider(providerId: string) {
    const settings = this.settings();
    settings.providers = settings.providers.filter(p => !pyEq(pyItem(p, "id"), providerId));
    if (pyEq(settings.active, providerId)) settings.active = null;
    return this.save(settings);
  }

  setActive(providerId: string | null) {
    const settings = this.settings();
    if (providerId !== null) this.provider(providerId);
    settings.active = providerId;
    return this.save(settings);
  }

  /** How fast clips play, as a multiple of the voice's own pace. */
  setSpeed(value: unknown) {
    const speed = pyFloatOf(value);
    if (!SPEEDS.includes(speed)) fail("Pick one of the listed speeds");
    const settings = this.settings();
    settings.speed = new PyFloat(speed);
    return this.save(settings);
  }

  private async key(provider: unknown, secretOf: SecretOf) {
    const key = await secretOf(pyItem(provider, "secret"));
    if (!pyTruthy(key)) fail(`Add ${this.kind(pyItem(provider, "kind")).label} in Settings > Providers`);
    return key as string;
  }

  /** The models and voices a provider offers this key. */
  async options(providerId: string, secretOf: SecretOf) {
    const provider = this.provider(providerId);
    const kind = this.kind(pyItem(provider, "kind"));
    const key = await this.key(provider, secretOf);
    return { models: await kind.models(this.http, key), voices: await kind.voices(this.http, key) };
  }

  /** A clip of the reply in the active voice, made once and kept: its id and its word timings. */
  async speak(text: string, secretOf: SecretOf): Promise<[string, unknown]> {
    const settings = this.settings();
    if (settings.active === null) fail("No voice provider is on");
    const provider = this.provider(settings.active);
    if (!pyTruthy(pyItem(provider, "voice"))) fail("Pick a voice in Settings > Model & profile");
    const spoken = pySlice(speakable(text), 0, MAX_CHARS);
    if (!spoken) fail("Nothing in that reply to read aloud");
    const fields = [pyItem(provider, "kind"), pyItem(provider, "voice"), pyItem(provider, "model"), spoken];
    const clip = createHash("sha256").update(pyJson(fields)).digest("hex");
    const path = join(this.clips, `${clip}.mp3`), timing = join(this.clips, `${clip}.json`);
    if (existsSync(path) && existsSync(timing)) return [clip, readJson(readFileSync(timing, "utf8"))];
    const kind = this.kind(pyItem(provider, "kind"));
    const key = await this.key(provider, secretOf);
    const audio: Uint8Array[] = [], said: unknown[] = [];
    let offset = 0;
    for (const piece of pieces(spoken)) {
      const [data, chars] = await kind.speak(this.http, key, pyItem(provider, "voice"), pyItem(provider, "model"), piece);
      audio.push(data);
      said.push(...words(chars, offset));
      offset += latest(chars.map(c => c[2]));
    }
    mkdirSync(this.clips, { recursive: true });
    writeFileSync(timing, pyJson(said));
    const partial = join(this.clips, `${clip}.part`);
    writeFileSync(partial, Buffer.concat(audio));
    renameSync(partial, path);
    return [clip, said];
  }

  clipPath(clip: string): string {
    const path = join(this.clips, `${clip}.mp3`);
    if (!CLIP.test(clip) || !existsSync(path)) throw new ClipMissing(clip);
    return path;
  }
}

/** Python's LookupError from clip_path: the route answers 404. */
export class ClipMissing extends Error {}

export function kinds() {
  return [{ kind: "elevenlabs", label: "ElevenLabs", secret: "ELEVENLABS_API_KEY", model: "eleven_v3_conversational" }];
}
