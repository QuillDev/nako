/** Files a transcript points at: MEDIA: tags in replies and image refs in user turns. */
import { isRecord } from "../errors.ts";

export const EXTS = [
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "svg", "mp4", "mov", "avi", "mkv", "webm", "3gp",
  "mp3", "m2a", "wav", "ogg", "opus", "m4a", "flac", "pdf", "docx", "doc", "odt", "rtf", "txt", "md",
  "epub", "xlsx", "xls", "ods", "csv", "tsv", "json", "xml", "yaml", "yml", "kmz", "kml", "geojson", "gpx",
  "pptx", "ppt", "odp", "key", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "apk", "ipa", "html", "htm",
].sort((a, b) => b.length - a.length);
export const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);

const QUOTED = "`[^`\\n]+`|\"[^\"\\n]+\"|'[^'\\n]+'";
const ROOT = "(?:~\\/|\\/|[A-Za-z]:[\\\\/])";

/** A MEDIA: tag anywhere in a line ending at a known extension, or a whole line holding just the tag. */
export const MEDIA = new RegExp(
  `MEDIA:[^\\S\\n]*(?<path>${QUOTED}|${ROOT}[^\\n]*?\\.(?:${EXTS.join("|")}))`
    + `(?=(?:\\s|[\`"'*_,;:)\\]}\\[])|MEDIA:|\\.(?:\\s|$)|$)`
    + `|^MEDIA:(?<line>${ROOT}[^\\n]+?)[^\\S\\n]*$`,
  "gim",
);

/** Attached image markers written into user turns. */
export const USER_IMAGE = new RegExp(`\\[Image attached at: (?<hint>[^\\n\\]]+)\\]|^@image:(?<ref>${QUOTED}|\\S+)[^\\S\\n]*$`, "gm");

/** Fenced blocks and inline code hold examples, never deliveries. */
const CODE = /```[\s\S]*?(?:```|$)|(?<!MEDIA:)(?<!@image:)`[^`\n]*`/g;

function unquote(value: string) {
  const first = value[0];
  return value.length > 1 && first !== undefined && "`\"'".includes(first) && value.at(-1) === first ? value.slice(1, -1) : value;
}

const masked = (text: string) => text.replace(CODE, (m) => " ".repeat(m.length));

export function mediaPaths(text: unknown): string[] {
  if (typeof text !== "string" || !text) return [];
  return Array.from(masked(text).matchAll(MEDIA), (m) => unquote(m.groups!.path ?? m.groups!.line!));
}

export function userImagePaths(text: unknown): string[] {
  if (typeof text !== "string" || !text) return [];
  return Array.from(masked(text).matchAll(USER_IMAGE), (m) => unquote(m.groups!.hint ?? m.groups!.ref!));
}

export function isImage(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && IMAGE_EXTS.has(path.slice(dot + 1).toLowerCase());
}

/** Every path a transcript shows: anything a reply delivered, and images a user attached. */
export function shownFiles(messages: unknown): Set<string> {
  const paths = new Set<string>();
  if (!Array.isArray(messages)) return paths;
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.role === "assistant") for (const p of mediaPaths(message.text)) paths.add(p);
    else if (message.role === "user") for (const p of userImagePaths(message.text)) if (isImage(p)) paths.add(p);
  }
  return paths;
}
