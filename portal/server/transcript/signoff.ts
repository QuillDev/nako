/** Nako's sign-off tag (`<signoff>line</signoff>`), the one place the Bun side strips it.
 *
 * Python has three strippers today, and they differ:
 * - hub.py `split_sign_off` (what the chat draws): a tag holding another tag isn't one, the tag
 *   and the whitespace around it become a paragraph break, a tag still streaming in at the end
 *   (`<`, `<sig`, `<signoff>proud of`, on a line of its own) goes too, and the text is stripped.
 *   It also returns the line itself: the last tag's text on one line, without quotes, at most 80.
 * - voice.py `_SIGN_OFF` (what speech reads): every `<signoff>...</signoff>` (shortest, across
 *   lines, even one holding another `<signoff>`) becomes one space; nothing else is touched.
 * - group_overview.py `SIGN_OFF` (summary snippets, "asked you?"): the same tag match, removed.
 */
import { END, S, START, ci, pySlice, pyStr, pyStrip, squash, truthy } from "./py.ts";

const OPEN = ci("<signoff>"), CLOSE = ci("</signoff>");
/** hub.SIGN_OFF_TAG: `\s*<signoff>((?:(?!</?signoff>).)*?)</signoff>\s*`, DOTALL | IGNORECASE. */
export const SIGN_OFF_TAG = new RegExp(`${S}*${OPEN}((?:(?!<\\/?${ci("signoff>")})[\\s\\S])*?)${CLOSE}${S}*`, "gu");
/** hub.SIGN_OFF_OPEN: the start of a tag still streaming in, on a line of its own at the end. */
const partial = ["s", "i", "g", "n", "o", "f", "f"].reduceRight((inner, ch) => `(?:${ci(ch)}${inner})?`, "");
export const SIGN_OFF_OPEN = new RegExp(`(?:${START}|\\n)${S}*(?:${OPEN}[^<\\n]*|<${partial})${END}`, "gu");
/** voice._SIGN_OFF and group_overview.SIGN_OFF: `<signoff>.*?</signoff>`, DOTALL | IGNORECASE. */
const ANY_TAG = new RegExp(`${OPEN}[\\s\\S]*?${CLOSE}`, "gu");

/** hub.split_sign_off: a reply without its sign-off tag (or the start of one still streaming), and the line. */
export function splitSignOff(text: unknown): [string, string | null] {
  const raw = truthy(text) ? pyStr(text) : "";
  const found = Array.from(raw.matchAll(SIGN_OFF_TAG), (m) => m[1]!);
  const clean = pyStrip(raw.replace(SIGN_OFF_TAG, "\n\n").replace(SIGN_OFF_OPEN, ""));
  const line = found.length ? pyStrip(squash(found.at(-1)!), "\"'` ") : "";
  return [clean, pySlice(line, 0, 80) || null];
}

/** voice.speakable's first step: each tag becomes a space, so the words around it stay apart. */
export const withoutSignOffForSpeech = (text: string) => text.replace(ANY_TAG, " ");
/** group_overview's clean_snippet and classify_thread: each tag is removed. */
export const withoutSignOffForOverview = (text: string) => text.replace(ANY_TAG, "");
