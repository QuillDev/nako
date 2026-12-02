/** Cases for /api/file, signing out and removing a passkey. File paths point into a fixture tree
 * built by `fixtures(root)`; every path check the route makes gets its own request. */
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, symlinkSync, utimesSync, writeFileSync, ftruncateSync } from "node:fs";
import { join } from "node:path";

type Step = { method?: string; path: string; login?: "current" | "second" | "other" | null; origin?: string | null; headers?: Record<string, string> } | { hub: { connected?: boolean; transcripts?: Record<string, unknown[]> } };
export type FilesCase = { name: string; connected?: boolean; transcripts?: Record<string, unknown[]>; requests: Step[] };

const S = "20261202_010101_aaaaaa", T = "20261202_010101_bbbbbb";
const MiB = 1024 * 1024;

/** The files the cases read: regular, symlinked, too big, not regular, unreadable, and a ~/ one. */
export function fixtures(root: string) {
  const files = join(root, "files"), home = join(root, "home");
  mkdirSync(join(files, "dir"), { recursive: true });
  mkdirSync(join(files, "sub"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(files, "report.pdf"), Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(Array.from({ length: 4096 }, (_, i) => i & 0xff))]));
  writeFileSync(join(files, "report.pdf.gz"), "a gzip sibling the client may be sent instead");
  writeFileSync(join(files, "page.html"), "<!doctype html><p>hi</p>");
  writeFileSync(join(files, "notes.txt"), "plain notes");
  writeFileSync(join(files, "photo.PNG"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(files, 'été "q".png'), "odd name");
  writeFileSync(join(files, "secret.txt"), "never shown in a transcript");
  writeFileSync(join(files, "empty.pdf"), "");
  writeFileSync(join(files, "noext"), "no extension");
  for (const [name, size] of [["exact.bin", 25 * MiB], ["big.bin", 25 * MiB + 1]] as const) {
    const fd = openSync(join(files, name), "w");
    ftruncateSync(fd, size);
    closeSync(fd);
  }
  writeFileSync(join(files, "locked.pdf"), "no read permission");
  chmodSync(join(files, "locked.pdf"), 0o000);
  symlinkSync(join(files, "report.pdf"), join(files, "link-to-report"));
  symlinkSync(join(files, "secret.txt"), join(files, "link-to-secret.txt"));
  symlinkSync(join(files, "missing.pdf"), join(files, "dangling.pdf"));
  symlinkSync(join(files, "dir"), join(files, "link-to-dir"));
  Bun.spawnSync(["mkfifo", join(files, "pipe")]);
  writeFileSync(join(home, "doc.pdf"), "in the home folder");
  // The HTTP answers include ETag and Last-Modified, so pin the source mtime.
  for (const dir of [files, home]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) utimesSync(join(dir, entry.name), 1764633600, 1764633600);
    }
  }
  return { files, home };
}

export function filesCases(root: string): FilesCase[] {
  const f = (name: string) => join(root, "files", name);
  const shown = [
    "report.pdf", "page.html", "notes.txt", 'été "q".png', "empty.pdf", "noext", "exact.bin", "big.bin", "locked.pdf",
    "link-to-report", "link-to-secret.txt", "dangling.pdf", "link-to-dir", "dir", "pipe", "sub/../secret.txt", "missing.pdf",
  ].map((name) => ({ role: "assistant", text: `MEDIA:${f(name)}` }));
  const transcripts = {
    [S]: [...shown, { role: "assistant", text: "MEDIA:~/doc.pdf" }, { role: "user", text: `[Image attached at: ${f("photo.PNG")}]` }, { role: "user", text: `[Image attached at: ${f("secret.txt")}]` },
      { role: "assistant", text: `an example, not a delivery: \`MEDIA:${f("secret.txt")}\`` }],
    [T]: [{ role: "assistant", text: `MEDIA:${f("notes.txt")}` }],
  };
  const file = (path: string, query = "", extra: Partial<{ method: string; login: null; headers: Record<string, string> }> = {}) =>
    ({ path: `/api/file?session=${S}&path=${encodeURIComponent(path)}${query}`, ...extra });
  return [
    {
      name: "files the transcript shows: types, inline or attachment, download",
      transcripts,
      requests: [file(f("report.pdf")), file(f("report.pdf"), "&download=1"), file(f("report.pdf"), "&download=true"), file(f("page.html")), file(f("page.html"), "&download=1"),
        file(f("notes.txt")), file(f("photo.PNG")), file(f('été "q".png')), file(f("empty.pdf")), file(f("noext")), file("~/doc.pdf"), file(f("report.pdf"), "", { method: "HEAD" })],
    },
    {
      name: "path checks: only shown, regular, at most 25 MiB, absolute or ~/",
      transcripts,
      requests: [file(f("secret.txt")), file(f("dir/../report.pdf")), file(f("sub/../secret.txt")), file(`${root}/files//report.pdf`), file(`${root}/./files/report.pdf`),
        file("files/report.pdf"), file("../report.pdf"), file("~doc.pdf"), file("~/../home/doc.pdf"), file(""), file(f("exact.bin")), file(f("big.bin")),
        file(f("dir")), file(f("pipe")), file(f("link-to-dir")), file(f("missing.pdf")), file(f("dangling.pdf")), file(f("link-to-report")), file(f("link-to-secret.txt")), file(f("locked.pdf"))],
    },
    {
      name: "sibling encodings, ranges and validators",
      transcripts,
      requests: [file(f("report.pdf"), "", { headers: { "Accept-Encoding": "gzip" } }), file(f("report.pdf"), "", { headers: { "Accept-Encoding": "br" } }),
        file(f("report.pdf"), "", { headers: { Range: "bytes=0-9" } }), file(f("report.pdf"), "", { headers: { Range: "bytes=99999-" } }), file(f("report.pdf"), "", { headers: { "If-None-Match": "*" } })],
    },
    {
      name: "sessions, sign-in and the gateway",
      transcripts,
      requests: [
        { path: `/api/file?path=${encodeURIComponent(f("report.pdf"))}` }, { path: `/api/file?session=bad%20id&path=${encodeURIComponent(f("report.pdf"))}` },
        { path: `/api/file?session=${S}%0A&path=${encodeURIComponent(f("report.pdf"))}` }, { path: `/api/file?session=${"a".repeat(121)}&path=${encodeURIComponent(f("report.pdf"))}` },
        { path: `/api/file?session=nope&path=${encodeURIComponent(f("report.pdf"))}` }, { path: `/api/file?session=${T}&path=${encodeURIComponent(f("report.pdf"))}` },
        file(f("report.pdf"), "", { login: null }),
        { hub: { connected: false } }, file(f("report.pdf")), file("relative"), { path: `/api/file?session=bad%20id&path=x` },
      ],
    },
    {
      name: "the shown list is remembered, and reread for a file it doesn't hold",
      transcripts: { [T]: [{ role: "assistant", text: `MEDIA:${f("notes.txt")}` }] },
      requests: [{ path: `/api/file?session=${T}&path=${encodeURIComponent(f("notes.txt"))}` }, { path: `/api/file?session=${T}&path=${encodeURIComponent(f("notes.txt"))}` },
        { hub: { transcripts: { [T]: [{ role: "assistant", text: `MEDIA:${f("notes.txt")}` }, { role: "assistant", text: `MEDIA:${f("report.pdf")}` }] } } },
        { path: `/api/file?session=${T}&path=${encodeURIComponent(f("report.pdf"))}` }, { path: `/api/file?session=${T}&path=${encodeURIComponent(f("secret.txt"))}` }],
    },
    {
      name: "signing out closes that login's sockets only",
      requests: [{ method: "POST", path: "/api/logout" }, { method: "POST", path: "/api/logout" }, { method: "POST", path: "/api/logout", login: "second", origin: "https://portal.example.test:443" },
        { method: "POST", path: "/api/logout", login: null }, { method: "POST", path: "/api/logout", login: "other", origin: "https://elsewhere.example.test" },
        { method: "POST", path: "/api/logout", login: "other", origin: "http://portal.example.test" }, { method: "POST", path: "/api/logout", login: "other", origin: null }],
    },
    {
      name: "removing a passkey ends its logins and closes their sockets",
      requests: [{ method: "POST", path: `/api/passkeys/${Buffer.from("passkey").toString("base64url")}/remove` }, { method: "POST", path: "/api/passkeys/!!!/remove" },
        { method: "POST", path: "/api/passkeys/a/remove" }, { method: "POST", path: `/api/passkeys/${Buffer.from("nobody").toString("base64url")}/remove` },
        { method: "POST", path: `/api/passkeys/${Buffer.from("other-passkey").toString("base64url")}/remove`, login: null },
        { method: "POST", path: `/api/passkeys/${Buffer.from("other-passkey").toString("base64url")}/remove`, origin: "https://elsewhere.example.test" },
        { method: "POST", path: `/api/passkeys/${Buffer.from("other-passkey").toString("base64url")}/remove` },
        { method: "POST", path: `/api/passkeys/${Buffer.from("other-passkey").toString("base64url")}/remove`, login: "other" }],
    },
  ];
}
