/** Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291), as the
 * Python portal's push.py sends it. Notifications carry only a title, a short line and the chat to
 * open; the browser vendor's push service sees ciphertext, never the conversation.
 *
 * HTTP goes through `PushHttp` (fetch by default). The VAPID key, the clock, each push's sender key
 * and salt can be injected so a test can compare every byte with what Python sends. */
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { createCipheriv, createECDH, createPrivateKey, ECDH, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { PyTypeError, urlsafeB64decode, ValueErrorNamed as PyValueError } from "../pybase64.ts";
import { pyItem, pyJson, pyRepr, pyTypeName } from "../store/python.ts";
import { pyLen } from "../transcript/py.ts";

export const RECORD_SIZE = 4096;
/** aiohttp.ClientTimeout(total=15) on each push service request, in seconds. */
export const PUSH_TIMEOUT = 15;
/** How long a VAPID token is good for, in seconds. */
export const TOKEN_LIFETIME = 12 * 3600;
const JWT_HEAD = '{"typ": "JWT", "alg": "ES256"}';

/** An OSError reading or creating the key file, with its errno name (ENOENT, EEXIST, EISDIR...). */
export class PyOSError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = ({ ENOENT: "FileNotFoundError", EISDIR: "IsADirectoryError", EEXIST: "FileExistsError", EACCES: "PermissionError", ENOTDIR: "NotADirectoryError" } as Record<string, string>)[code] ?? "OSError";
  }
}
/** Python's OverflowError: an ArithmeticError, so the portal answers 500, not 400. */
export class PyOverflowError extends Error {
  override name = "OverflowError";
}

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");

/** `_unb64`: urlsafe base64 with the padding put back, counting code points as Python does. */
function unb64(text: unknown): Uint8Array {
  if (typeof text !== "string") throw new PyTypeError(`object of type '${pyTypeName(text)}' has no len()`);
  return urlsafeB64decode(text + "=".repeat((4 - (pyLen(text) % 4)) % 4));
}

/** The key's public point, uncompressed (0x04 || x || y). */
function rawPublic(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
}

const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, length));

/** The receiver's P-256 point in either SEC1 form Python accepts (compressed or uncompressed), uncompressed. */
function receiverPoint(p256dh: unknown): Buffer {
  const encoded = unb64(p256dh);
  if (!encoded.length) throw new PyValueError("data must not be an empty byte string");
  if (![2, 3, 4].includes(encoded[0]!)) throw new PyValueError("Unsupported elliptic curve point type");
  try {
    return ECDH.convertKey(encoded, "prime256v1", undefined, undefined, "uncompressed") as Buffer;
  } catch {
    throw new PyValueError("Invalid EC key.");
  }
}

export type EncryptOptions = { sender?: () => KeyObject; salt?: () => Uint8Array };

/** The aes128gcm body for one subscription. Like push.py, the receiver key is read first, then the
 * sender key and salt are made, then the auth secret is read. */
export function encrypt(payload: Uint8Array, p256dh: unknown, auth: unknown, options: EncryptOptions = {}): Buffer {
  const receiver = receiverPoint(p256dh);
  const sender = options.sender?.() ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const salt = options.salt?.() ?? randomBytes(16);
  const exchange = createECDH("prime256v1");
  exchange.setPrivateKey(Buffer.from(sender.export({ format: "jwk" }).d!, "base64url"));
  const shared = exchange.computeSecret(receiver);
  const asPublic = rawPublic(sender);
  const ikm = hkdf(unb64(auth), shared, Buffer.concat([Buffer.from("WebPush: info\0"), receiver, asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const record = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([salt, size, Buffer.from([asPublic.length]), asPublic, record]);
}

// urllib.parse.urlsplit's scheme and netloc, with the checks that make it raise ValueError.
const C0_OR_SPACE = /^[\x00-\x20]+/u;
const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/u;

function ipv4(text: string): boolean {
  if (!text) return false;
  const octets = text.split(".");
  return octets.length === 4 && octets.every((o) => /^[0-9]{1,3}$/u.test(o) && !(o !== "0" && o[0] === "0") && Number(o) <= 255);
}

/** `text.split(sep, maxsplit)` */
function splitMax(text: string, sep: string, max: number): string[] {
  const parts = text.split(sep);
  return parts.length <= max + 1 ? parts : [...parts.slice(0, max), parts.slice(max).join(sep)];
}

/** Whether ipaddress.IPv6Address accepts the text. */
function ipv6(text: string): boolean {
  const percent = text.indexOf("%");
  let address = text;
  if (percent >= 0) {
    const scope = text.slice(percent + 1);
    if (!scope || scope.includes("%")) return false;
    address = text.slice(0, percent);
  }
  if (!address || pyLen(address) > 45) return false;
  const parts = splitMax(address, ":", 9);
  if (parts.length < 3) return false;
  if (parts.at(-1)!.includes(".")) {
    if (!ipv4(parts.pop()!)) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  let skip = -1;
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i]) continue;
    if (skip >= 0) return false;
    skip = i;
  }
  let high: number, low: number;
  if (skip >= 0) {
    high = skip;
    low = parts.length - skip - 1;
    if (!parts[0] && --high) return false;
    if (!parts.at(-1) && --low) return false;
    if (8 - (high + low) < 1) return false;
  } else {
    if (parts.length !== 8 || !parts[0] || !parts.at(-1)) return false;
    high = parts.length;
    low = 0;
  }
  const hextet = (h: string) => /^[0-9a-fA-F]{1,4}$/u.test(h);
  return parts.slice(0, high).every(hextet) && parts.slice(parts.length - low).every(hextet);
}

function checkBracketed(netloc: string) {
  const hostAndPort = netloc.slice(netloc.lastIndexOf("@") + 1);
  const open = hostAndPort.indexOf("[");
  let host: string;
  if (open >= 0) {
    if (open > 0) throw new PyValueError("Invalid IPv6 URL");
    const inside = hostAndPort.slice(open + 1), close = inside.indexOf("]");
    host = close >= 0 ? inside.slice(0, close) : inside;
    const port = close >= 0 ? inside.slice(close + 1) : "";
    if (port && !port.startsWith(":")) throw new PyValueError("Invalid IPv6 URL");
  } else {
    const colon = hostAndPort.indexOf(":");
    host = colon >= 0 ? hostAndPort.slice(0, colon) : hostAndPort;
  }
  if (host.startsWith("v") || host.startsWith("V")) {
    if (!/^[vV][a-fA-F0-9]+\.[^\n]+$/u.test(host)) throw new PyValueError("IPvFuture address is invalid");
  } else if (ipv4(host) && !host.includes("/")) {
    throw new PyValueError("An IPv4 address cannot be in brackets");
  } else if (host.includes("/") || !ipv6(host)) {
    throw new PyValueError(`${pyRepr(host)} does not appear to be an IPv4 or IPv6 address`);
  }
}

function checkNetloc(netloc: string) {
  if (!netloc || /^[\x00-\x7f]*$/u.test(netloc)) return;
  const n = netloc.replace(/[@:#?]/gu, "");
  const normalized = n.normalize("NFKC");
  if (n === normalized) return;
  for (const ch of "/?#@:") {
    if (normalized.includes(ch)) throw new PyValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}

/** `urlparse(url)`'s scheme and netloc. */
export function schemeAndNetloc(url: string): [string, string] {
  let rest = url.replace(C0_OR_SPACE, "").replace(/[\t\r\n]/gu, "");
  let scheme = "", netloc = "";
  const colon = rest.indexOf(":");
  if (colon > 0 && /^[A-Za-z]/u.test(rest) && SCHEME_CHARS.test(rest.slice(0, colon))) {
    scheme = rest.slice(0, colon).toLowerCase();
    rest = rest.slice(colon + 1);
  }
  if (rest.startsWith("//")) {
    const end = rest.slice(2).search(/[/?#]/u);
    netloc = end < 0 ? rest.slice(2) : rest.slice(2, 2 + end);
    const open = netloc.includes("["), close = netloc.includes("]");
    if (open !== close) throw new PyValueError("Invalid IPv6 URL");
    if (open && close) checkBracketed(netloc);
  }
  checkNetloc(netloc);
  return [scheme, netloc];
}

export type VapidOptions = { clock?: () => number; generate?: () => KeyObject };

/** The server's push identity: one P-256 key kept beside the portal database, PKCS#8 PEM, mode 0600. */
export class Vapid {
  readonly key: KeyObject;
  private readonly clock: () => number;

  constructor(path: string, readonly subject: string, options: VapidOptions = {}) {
    this.clock = options.clock ?? (() => Date.now() / 1000);
    if (existsSync(path)) {
      this.key = loadKey(path);
      return;
    }
    this.key = options.generate?.() ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    const pem = this.key.export({ type: "pkcs8", format: "pem" });
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      throw osError(error, path);
    }
    try {
      writeSync(fd, pem);
    } finally {
      closeSync(fd);
    }
  }

  get publicKey(): string {
    return b64(rawPublic(this.key));
  }

  /** The Authorization header for one push service. */
  header(endpoint: string): string {
    const [scheme, netloc] = schemeAndNetloc(endpoint);
    const head = b64(Buffer.from(JWT_HEAD));
    const claims = b64(Buffer.from(pyJson(new Map<string, unknown>([["aud", `${scheme}://${netloc}`], ["exp", Math.trunc(this.clock()) + TOKEN_LIFETIME], ["sub", this.subject]]))));
    const signature = sign("sha256", Buffer.from(`${head}.${claims}`), { key: this.key, dsaEncoding: "ieee-p1363" });
    // r and s each go in 32 bytes; a key on a bigger curve doesn't fit (Python's OverflowError).
    if (signature.length !== 64) throw new PyOverflowError("int too big to convert");
    return `vapid t=${head}.${claims}.${b64(signature)}, k=${this.publicKey}`;
  }
}

const ERRNO: Record<string, [number, string]> = {
  ENOENT: [2, "No such file or directory"], EACCES: [13, "Permission denied"], EEXIST: [17, "File exists"],
  ENOTDIR: [20, "Not a directory"], EISDIR: [21, "Is a directory"],
};
/** The OSError Python raises for `path`, with its `[Errno n] text: 'path'` message. */
function osError(error: unknown, path: string): PyOSError {
  const code = (error as { code?: string }).code ?? "EIO";
  const [errno, text] = ERRNO[code] ?? [0, (error as Error).message];
  return new PyOSError(code, `[Errno ${errno}] ${text}: ${pyRepr(path)}`);
}

const PRIVATE_LABELS = new Set(["PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "DSA PRIVATE KEY"]);

function loadKey(path: string): KeyObject {
  let pem: Buffer;
  try {
    pem = readFileSync(path);
  } catch (error) {
    throw osError(error, path);
  }
  const labels = [...pem.toString("latin1").matchAll(/-----BEGIN ([^-\n]*)-----[\s\S]*?-----END \1-----/gu)].map((m) => m[1]!);
  if (!labels.length) throw new PyValueError(`Unable to load PEM file. See https://cryptography.io/en/latest/faq/#why-can-t-i-import-my-pem-file for more details. MalformedFraming`);
  if (!labels.some((label) => PRIVATE_LABELS.has(label))) throw new PyValueError("Valid PEM but no BEGIN/END delimiters for a private key found. Are you sure this is a private key?");
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MISSING_PASSPHRASE") throw new PyTypeError("Password was not given but private key is encrypted");
    // Python's message here ends in its ASN.1 parser's own detail, which Bun can't reproduce.
    throw new PyValueError("Could not deserialize key data.");
  }
  if (key.asymmetricKeyType !== "ec") throw new PyValueError(`${path} is not a P-256 key`);
  return key;
}

export type PushRequest = { body: Uint8Array; headers: Array<[string, string]>; timeout: number };
export type PushHttp = (url: string, request: PushRequest) => Promise<{ status: number }>;
export type PushStore = { pushes(): Array<{ endpoint: string; keys: unknown }>; removePush(endpoint: string): void };
export type PusherOptions = EncryptOptions & { log?: (line: string) => void };

const fetchPush: PushHttp = async (url, request) => {
  const response = await fetch(url, { method: "POST", body: Buffer.from(request.body), headers: request.headers, signal: AbortSignal.timeout(request.timeout * 1000) });
  await response.arrayBuffer();
  return { status: response.status };
};

export class Pusher {
  private readonly log: (line: string) => void;

  constructor(readonly http: PushHttp = fetchPush, readonly store: PushStore, readonly vapid: Vapid, readonly options: PusherOptions = {}) {
    this.log = options.log ?? ((line) => console.warn(line));
  }

  /** Sends to every subscription at once; answers how many push services took it. A subscription the
   * service says is gone (404 or 410) is dropped; any other failure leaves it for next time. */
  async notify(title: string, body: string, session: string | null = null): Promise<number> {
    const payload = Buffer.from(pyJson(new Map<string, unknown>([["title", title], ["body", body], ["session", session]])));
    const deliver = async ({ endpoint, keys }: { endpoint: string; keys: unknown }) => {
      try {
        const data = encrypt(payload, pyItem(keys, "p256dh"), pyItem(keys, "auth"), this.options);
        const headers: Array<[string, string]> = [
          ["Authorization", this.vapid.header(endpoint)],
          ["Content-Encoding", "aes128gcm"],
          ["Content-Type", "application/octet-stream"],
          ["TTL", "86400"],
          ["Urgency", "high"],
        ];
        const response = await this.http(endpoint, { body: data, headers, timeout: PUSH_TIMEOUT });
        if (response.status === 404 || response.status === 410) {
          // The browser dropped this subscription.
          this.store.removePush(endpoint);
        } else if (response.status < 300) {
          return 1;
        } else {
          this.log(`Nako portal push got ${response.status} from ${schemeAndNetloc(endpoint)[1]}`);
        }
      } catch (error) {
        // An invalid subscription must not stop delivery to the others.
        this.log(`Nako portal push failed: ${(error as Error).name}`);
      }
      return 0;
    };
    const subscriptions = this.store.pushes();
    if (!subscriptions.length) return 0;
    const delivered = await Promise.all(subscriptions.map(deliver));
    return delivered.reduce<number>((sum, n) => sum + n, 0);
  }
}
