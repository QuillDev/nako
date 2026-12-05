/** Cases for sending a message: request bodies (base64) with their Content-Type, and scripted hub answers. */
type Answer = unknown | { raise: "value" | "offline"; message?: string };
export type MessagesCase = {
  name: string;
  connected?: boolean;
  answers?: Record<string, Answer>;
  requests: { path: string; type?: string | null; body?: string; signed_in?: boolean }[];
};

const S = "20261202_010101_aaaaaa";
const SEND = `/api/sessions/${S}/messages`;
const NEW = "/api/sessions";
const B = "parityboundary";
const b64 = (raw: Uint8Array | string) => Buffer.from(raw).toString("base64");

type Part = { name?: string; filename?: string; disposition?: string; type?: string; data: Uint8Array | string };
function form(parts: Part[], boundary = B, ending = `--${boundary}--\r\n`) {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const disposition = p.disposition ?? `form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ""}`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n${p.type !== undefined ? `Content-Type: ${p.type}\r\n` : ""}\r\n`, "latin1"));
    chunks.push(Buffer.from(p.data));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(ending, "latin1"));
  return b64(Buffer.concat(chunks));
}
const multipart = (parts: Part[], path = SEND, boundary = B) => ({ path, type: `multipart/form-data; boundary=${boundary}`, body: form(parts, boundary) });
const urlencoded = (body: string, path = SEND, type = "application/x-www-form-urlencoded") => ({ path, type, body: b64(body) });
const bytes = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const MiB = 1024 * 1024;

export const messagesCases: MessagesCase[] = [
  {
    name: "a message with text, an id and files",
    requests: [
      multipart([{ name: "text", data: "hello\r\nthere\r\n" }, { name: "id", data: "  client-1 " }, { name: "file", filename: "shot.png", type: "image/png", data: bytes(300) }, { name: "file", filename: "notes.txt", data: "plain" }]),
      multipart([{ name: "text", data: "no id" }, { name: "id", data: "   " }]),
      multipart([{ name: "file", filename: "dir/sub/name.pdf", type: "", data: bytes(10) }, { name: "file", filename: "", type: "text/plain", data: "skipped" }, { name: "file", type: "text/plain", data: "not a file" }]),
      multipart([{ name: "file", filename: "noext", data: bytes(4) }, { name: "file", filename: "a.weird", type: "application/x-made-up", data: bytes(4) }, { name: "file", filename: "UPPER.JPG", data: bytes(4) }]),
      multipart([{ name: "file", disposition: `form-data; name="file"; filename*=UTF-8''%C3%A9t%C3%A9.txt`, type: "text/plain", data: "star" }, { name: "text", data: "x" }]),
      multipart([{ name: "text", type: "application/octet-stream", data: "raw bytes \x01" }]),
      multipart([{ name: "text", type: "text/plain; charset=latin-1", data: Buffer.from([0x63, 0x61, 0x66, 0xe9]) }]),
      multipart([{ name: "text", data: "" }]),
      multipart([]),
    ],
  },
  {
    name: "urlencoded and other bodies",
    requests: [urlencoded("text=hello+world&id=abc"), urlencoded("text=caf%C3%A9%20%2B&id="), urlencoded("text=a&text=b"), urlencoded("text=x  \n"), urlencoded(""), { path: SEND, type: null, body: b64("text=hi") },
      { path: SEND, type: "application/json", body: b64('{"text": "hi"}') }, { path: SEND, type: "text/plain", body: b64("text=hi") }, urlencoded("text=%ff")],
  },
  {
    name: "malformed forms",
    requests: [
      { path: SEND, type: "multipart/form-data", body: form([{ name: "text", data: "x" }]) },
      { path: SEND, type: `multipart/form-data; boundary=${"b".repeat(71)}`, body: form([{ name: "text", data: "x" }], "b".repeat(71)) },
      { path: SEND, type: `multipart/form-data; boundary=${B}`, body: b64("no boundary in here") },
      { path: SEND, type: `multipart/form-data; boundary=${B}`, body: form([{ name: "text", data: "x" }], B, "") },
      multipart([{ disposition: "form-data", data: "nameless" }]),
      multipart([{ disposition: 'form-data; name="text"; name="dup"', data: "x" }]),
    ],
  },
  {
    name: "the 25 MiB file limit",
    requests: [multipart([{ name: "text", data: "fits" }, { name: "file", filename: "at-limit.bin", type: "application/octet-stream", data: bytes(25 * MiB) }]),
      multipart([{ name: "file", filename: "over.bin", type: "application/octet-stream", data: bytes(25 * MiB + 1) }]),
      multipart([{ name: "file", filename: "over.bin", type: "application/octet-stream", data: bytes(25 * MiB + 1) }], NEW)],
  },
  {
    name: "the 60 MiB body limit",
    requests: [multipart([{ name: "file", filename: "a.bin", type: "application/octet-stream", data: bytes(20 * MiB, 1) }, { name: "file", filename: "b.bin", type: "application/octet-stream", data: bytes(20 * MiB, 2) }, { name: "file", filename: "c.bin", type: "application/octet-stream", data: bytes(21 * MiB, 3) }])],
  },
  {
    name: "a new chat: text, files, model",
    answers: { create: { status: "started", id: "m1" } },
    requests: [
      multipart([{ name: "text", data: "start this" }], NEW),
      multipart([{ name: "text", data: "with a model" }, { name: "model", data: '{"provider": "big", "model": "large", "effort": 2.0}' }], NEW),
      multipart([{ name: "text", data: "model not an object" }, { name: "model", data: "[1]" }], NEW),
      multipart([{ name: "text", data: "model null" }, { name: "model", data: "null" }], NEW),
      multipart([{ name: "text", data: "model broken" }, { name: "model", data: "{" }], NEW),
      multipart([{ name: "text", data: "model empty" }, { name: "model", data: "" }], NEW),
      multipart([{ name: "text", data: "   " }], NEW),
      multipart([{ name: "file", filename: "only.png", type: "image/png", data: bytes(20) }], NEW),
      urlencoded("text=hi&model=%7B%22provider%22%3A+%22big%22%7D", NEW),
    ],
  },
  {
    name: "refusals, offline and sign-in",
    connected: false,
    requests: [multipart([{ name: "text", data: "x" }]), multipart([{ name: "text", data: "x" }], NEW), { ...multipart([{ name: "text", data: "x" }], "/api/sessions/bad%20id/messages") }, { ...multipart([{ name: "text", data: "x" }]), signed_in: false }],
  },
  {
    name: "the hub's own refusals",
    answers: { send: { raise: "value", message: "Nothing to send" }, create: { raise: "value", message: "That chat isn't open" } },
    requests: [multipart([{ name: "text", data: "  " }]), multipart([{ name: "text", data: "x" }], NEW)],
  },
];
