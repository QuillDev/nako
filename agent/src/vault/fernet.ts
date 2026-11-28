import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Pure Node/Bun implementation of Python `cryptography.fernet.Fernet`.
 * Spec: version(1=0x80) || timestamp(8 BE) || iv(16) || aes-128-cbc(plaintext) || hmac-sha256(32),
 * URL-safe base64 encoded with `=` padding.
 */
function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_");
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replaceAll("-", "+").replaceAll("_", "/");
  return Buffer.from(padded, "base64");
}

export function generateFernetKey(): Buffer {
  return Buffer.from(toBase64Url(randomBytes(32)), "ascii");
}

export class Fernet {
  readonly #signingKey: Buffer;
  readonly #encryptionKey: Buffer;

  constructor(keyBytes: Buffer | string) {
    const raw = fromBase64Url(typeof keyBytes === "string" ? keyBytes.trim() : keyBytes.toString("ascii").trim());
    if (raw.length !== 32) {
      throw new Error("Fernet key must be 32 url-safe base64-encoded bytes");
    }
    this.#signingKey = raw.subarray(0, 16);
    this.#encryptionKey = raw.subarray(16, 32);
  }

  encrypt(plaintext: Buffer | string, nowSeconds = Math.floor(Date.now() / 1000)): Buffer {
    const data = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
    const iv = randomBytes(16);
    const header = Buffer.alloc(1 + 8 + 16);
    header[0] = 0x80;
    header.writeBigUInt64BE(BigInt(nowSeconds), 1);
    iv.copy(header, 9);

    const cipher = createCipheriv("aes-128-cbc", this.#encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    const body = Buffer.concat([header, ciphertext]);
    const mac = createHmac("sha256", this.#signingKey).update(body).digest();
    const token = Buffer.concat([body, mac]);
    return Buffer.from(toBase64Url(token), "ascii");
  }

  decrypt(tokenBytes: Buffer | string): Buffer {
    const tokenStr = typeof tokenBytes === "string" ? tokenBytes.trim() : tokenBytes.toString("ascii").trim();
    const raw = fromBase64Url(tokenStr);
    if (raw.length < 1 + 8 + 16 + 16 + 32 || raw[0] !== 0x80) {
      throw new Error("Invalid Fernet token");
    }
    const body = raw.subarray(0, raw.length - 32);
    const mac = raw.subarray(raw.length - 32);
    const expected = createHmac("sha256", this.#signingKey).update(body).digest();
    if (!timingSafeEqual(mac, expected)) {
      throw new Error("Invalid Fernet signature");
    }
    const iv = body.subarray(9, 25);
    const ciphertext = body.subarray(25);
    const decipher = createDecipheriv("aes-128-cbc", this.#encryptionKey, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
}
