/** media.py: files a transcript points at, MEDIA: tags in replies and image refs in user turns. */
import { ASCII_LETTER_CI, BOL, END, EOL, NOT_S, PyCrash, S, S_NO_NEWLINE, ci, get, pyIter, pyLen, pyLower, pySlice, textOr } from "./py.ts";

/** Hermes's own MEDIA_DELIVERY_EXTS, longest first (a stable sort, as Python's). */
export const EXTS = [
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "svg", "mp4", "mov", "avi", "mkv", "webm", "3gp",
  "mp3", "m2a", "wav", "ogg", "opus", "m4a", "flac", "pdf", "docx", "doc", "odt", "rtf", "txt", "md",
  "epub", "xlsx", "xls", "ods", "csv", "tsv", "json", "xml", "yaml", "yml", "kmz", "kml", "geojson", "gpx",
  "pptx", "ppt", "odp", "key", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "apk", "ipa", "html", "htm",
].sort((a, b) => b.length - a.length);
export const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);

const QUOTED = "`[^`\\n]+`|\"[^\"\\n]+\"|'[^'\\n]+'";
const ROOT_CI = `(?:~\\/|\\/|${ASCII_LETTER_CI}:[\\\\/])`;
/** A tag anywhere in a line, ending at a known extension; or a whole line holding just the tag (IGNORECASE | MULTILINE). */
export const MEDIA = new RegExp(
  `${ci("MEDIA:")}${S_NO_NEWLINE}*(?<path>${QUOTED}|${ROOT_CI}[^\\n]*?\\.(?:${EXTS.map(ci).join("|")}))`
    + `(?=(?:${S}|[\`"'*_,;:)\\]}\\[])|${ci("MEDIA:")}|\\.(?:${S}|${EOL})|${EOL})`
    + `|${BOL}${ci("MEDIA:")}(?<line>${ROOT_CI}[^\\n]+?)${S_NO_NEWLINE}*${EOL}`,
  "gu",
);
/** What Hermes writes into a user turn for an attached image (MULTILINE). */
export const USER_IMAGE = new RegExp(`\\[Image attached at: (?<hint>[^\\n\\]]+)\\]|${BOL}@image:(?<ref>${QUOTED}|${NOT_S}+)${S_NO_NEWLINE}*${EOL}`, "gu");
/** Fenced blocks and inline code hold examples, never deliveries. */
const CODE = new RegExp(`\`\`\`[\\s\\S]*?(?:\`\`\`|${END})|(?<!MEDIA:)(?<!@image:)\`[^\`\\n]*\``, "gu");

function unquote(value: string) {
  const first = value[0];
  return pyLen(value) > 1 && first !== undefined && "`\"'".includes(first) && value.at(-1) === first ? pySlice(value, 1, -1) : value;
}
const masked = (text: string) => text.replace(CODE, (m) => " ".repeat(pyLen(m)));

export function mediaPaths(text: unknown) {
  return Array.from(masked(textOr(text)).matchAll(MEDIA), (m) => unquote(m.groups!.path ?? m.groups!.line!));
}
export function userImagePaths(text: unknown) {
  return Array.from(masked(textOr(text)).matchAll(USER_IMAGE), (m) => unquote(m.groups!.hint ?? m.groups!.ref!));
}
export function isImage(path: unknown) {
  if (typeof path !== "string") throw new PyCrash("not str");
  return path.includes(".") ? IMAGE_EXTS.has(pyLower(path.slice(path.lastIndexOf(".") + 1))) : false;
}
/** Every path a transcript shows: anything a reply delivered, and images a user attached. A set, as in Python. */
export function shownFiles(messages: unknown) {
  const paths = new Set<string>();
  for (const message of pyIter(messages)) {
    const text = get(message, "text");
    const role = get(message, "role");
    if (role === "assistant") for (const p of mediaPaths(text)) paths.add(p);
    else if (role === "user") for (const p of userImagePaths(text)) if (isImage(p)) paths.add(p);
  }
  return paths;
}
