/** Push parity cases: push_driver.py runs them through push.py, push.test.ts through push.ts.
 * Keys come from fixed scalars, so both sides make the same keys; every host is made up. */
import { createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";

/** A P-256 key from a 32-byte scalar (hex), the way `ec.derive_private_key` makes it. */
export function keyFromScalar(hex: string): KeyObject {
  const d = Buffer.from(hex.padStart(64, "0"), "hex");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  return createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: d.toString("base64url"), x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
}

const scalar = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const publicOf = (n: number, form: "uncompressed" | "compressed" = "uncompressed") => {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(scalar(n), "hex"));
  return ecdh.getPublicKey("base64url", form);
};
const AUTH = Buffer.from("0123456789abcdef").toString("base64url");
const VAPID = scalar(0x11);
const senders = (count: number) => Array.from({ length: count }, (_, i) => scalar(0x21 + i));

export type PushCase = {
  name: string;
  scalars?: string[];
  clock?: number;
  subject?: string;
  path?: string;
  mkdir?: boolean;
  pem?: string;
  headers?: string[];
  encrypt?: Array<[string, unknown, unknown]>;
  subscriptions?: Array<[string, unknown]>;
  replies?: Record<string, number | string>;
  notify?: [string, string, string | null];
};

const ENDPOINTS = [
  "https://push.example.test/send/abc",
  "HTTPS://Push.Example.Test:8443/x?y=1#z",
  "https://user:pw@push.example.test/x",
  "https://push.example.test",
  "https://push.example.test?q",
  "https://push.example.test#f/x",
  "push.example.test/no-scheme",
  "//push.example.test/no-scheme",
  "https:push.example.test",
  "1https://push.example.test/x",
  "  \x01https://push.example.test/leading",
  "ht\ttps://push.example.test/tab",
  "https://[::1]:8443/x",
  "https://[2001:db8::1%eth0]/x",
  "https://[::ffff:192.0.2.1]/x",
  "https://[::1/x",
  "https://::1]/x",
  "https://[v1.future]/x",
  "https://[v1]/x",
  "https://[192.0.2.1]/x",
  "https://[zz]/x",
  "https://a[::1]/x",
  "https://[::1]x/y",
  "https://[1:2:3:4:5:6:7:8:9]/x",
  "https://[1::2::3]/x",
  "https://[0000:0000:0000:0000:0000:0000:255.255.255.255]/x",
  "https://[1:2:3:4::5:6:7:8]/x",
  "https://[1::12345]/x",
  "https://[::ffff:192.0.2.01]/x",
  "https://[::ffff:192.0.2.255]/x",
  "https://[::ffff:192.0.2.256]/x",
  "https://[::1:2:3:4:5:6:7]/x",
  "https://push.\u2100.example.test/x",
  "https://push.ex\u00e4mple.test/x",
  "",
];

export function cases(): PushCase[] {
  return [
    {
      name: "a new key: the file, the token for every endpoint shape, and payload bodies",
      scalars: [VAPID, ...senders(9)],
      clock: 1764633600.75,
      subject: "mailto:s\u00e4m@example.test",
      headers: ENDPOINTS,
      encrypt: [
        ["{\"title\": \"fix the build\"}", publicOf(0x51), AUTH],
        ["", publicOf(0x52, "compressed"), AUTH],
        ["\u00fcnicode \ud83d\ude00", `${publicOf(0x53)}==`, `${AUTH}=`],
        ["x".repeat(5000), publicOf(0x54), AUTH],
        ["bad receiver", "", AUTH],
        ["bad receiver", "AAAA", AUTH],
        ["bad receiver", Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url"), AUTH],
        ["bad receiver", 5, AUTH],
        ["bad auth", publicOf(0x55), "Q"],
        ["bad auth", publicOf(0x55), "QQ==QU"],
        ["empty auth", publicOf(0x55), ""],
        ["padding inside auth", publicOf(0x55), "QQ=x"],
        ["padding inside then more", publicOf(0x55), "QQ=Q="],
        ["non-ascii", "\u00e9", AUTH],
      ],
    },
    {
      name: "a notification reaches live subscriptions and drops only the ones the service says are gone",
      scalars: [VAPID, ...senders(16)],
      notify: ["fix the build", "done \u2713", "20261024_020202_bbbbbb"],
      subscriptions: [
        ["https://push.example.test/ok-201", { p256dh: publicOf(0x61), auth: AUTH }],
        ["https://push.example.test/ok-200", { p256dh: publicOf(0x62), auth: AUTH }],
        ["https://push.example.test/ok-299", { p256dh: publicOf(0x63), auth: AUTH }],
        ["https://push.example.test/redirect-300", { p256dh: publicOf(0x64), auth: AUTH }],
        ["https://push.example.test/gone-404", { p256dh: publicOf(0x65), auth: AUTH }],
        ["https://push.example.test/gone-410", { p256dh: publicOf(0x66), auth: AUTH }],
        ["https://push.example.test/forbidden-403", { p256dh: publicOf(0x67), auth: AUTH }],
        ["https://push.example.test/405", { p256dh: publicOf(0x68), auth: AUTH }],
        ["https://push.example.test/409", { p256dh: publicOf(0x69), auth: AUTH }],
        ["https://push.example.test/411", { p256dh: publicOf(0x6a), auth: AUTH }],
        ["https://push.example.test/500", { p256dh: publicOf(0x6b), auth: AUTH }],
        ["https://push.example.test/broken-link", { p256dh: publicOf(0x6c), auth: AUTH }],
        ["https://push.example.test/bad-key", { p256dh: "AAAA", auth: AUTH }],
        ["https://push.example.test/no-auth", { p256dh: publicOf(0x6d) }],
        ["https://push.example.test/keys-not-a-dict", "keys"],
        ["https://[::1/bad-url", { p256dh: publicOf(0x6e), auth: AUTH }],
        ["https://push.example.test/bad-padding", { p256dh: publicOf(0x6f), auth: "Q" }],
      ],
      replies: {
        "https://push.example.test/ok-200": 200,
        "https://push.example.test/ok-299": 299,
        "https://push.example.test/redirect-300": 300,
        "https://push.example.test/gone-404": 404,
        "https://push.example.test/gone-410": 410,
        "https://push.example.test/forbidden-403": 403,
        "https://push.example.test/405": 405,
        "https://push.example.test/409": 409,
        "https://push.example.test/411": 411,
        "https://push.example.test/500": 500,
        "https://push.example.test/broken-link": "ClientConnectorError",
      },
    },
    { name: "no subscriptions sends nothing", scalars: [VAPID], notify: ["t", "b", null] },
    { name: "a null session", scalars: [VAPID, ...senders(1)], notify: ["t", "b", null], subscriptions: [["https://push.example.test/a", { p256dh: publicOf(0x71), auth: AUTH }]] },
  ];
}

/** Key files: one Python or another tool wrote, and the ones Python refuses. */
export function keyFileCases(): PushCase[] {
  // This throwaway key's bytes are part of the expected answer; use the same scalar every run.
  const d = Buffer.alloc(48, 0x35);
  const ecdh = createECDH("secp384r1");
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const p384 = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-384", d: d.toString("base64url"), x: point.subarray(1, 49).toString("base64url"), y: point.subarray(49).toString("base64url") } });
  const ed = generateKeyPairSync("ed25519").privateKey;
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const own = keyFromScalar(scalar(0x33));
  const headers = ["https://push.example.test/x"];
  return [
    { name: "a PKCS#8 key on file is used as is", pem: own.export({ type: "pkcs8", format: "pem" }) as string, headers },
    { name: "a SEC1 (EC PRIVATE KEY) file works too", pem: own.export({ type: "sec1", format: "pem" }) as string, headers },
    { name: "junk before the PEM block is skipped", pem: `notes\n${own.export({ type: "pkcs8", format: "pem" })}`, headers },
    { name: "a P-384 key loads but can't sign a token", pem: p384.export({ type: "pkcs8", format: "pem" }) as string, headers },
    { name: "an Ed25519 key", pem: ed.export({ type: "pkcs8", format: "pem" }) as string },
    { name: "an RSA key", pem: rsa.export({ type: "pkcs8", format: "pem" }) as string },
    { name: "an encrypted key", pem: own.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "made-up" }) as string },
    { name: "a public key", pem: createPublicKey(own).export({ type: "spki", format: "pem" }) as string },
    { name: "a file that isn't PEM", pem: "garbage" },
    { name: "an empty file", pem: "" },
    { name: "a directory where the key goes", mkdir: true },
    { name: "a folder that doesn't exist", path: "missing/vapid.pem", scalars: [scalar(0x34)] },
  ];
}
