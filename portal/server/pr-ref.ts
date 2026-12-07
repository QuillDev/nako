import { PyError, pyReprAny, pyToInt } from "./machine/py.ts";
import { isDict, pyGet, pyStr, pyStrip, pyTruthy } from "./store/python.ts";
import { WORD_CLASS } from "./transcript/py.ts";
import { DIGITS } from "./transcript/unicode-tables.ts";

const DIGIT_CLASS = DIGITS.map(([cp]) => `\\u{${cp.toString(16)}}`).join("");
const SEG = `[${WORD_CLASS}.\\-]+`;
const PR_URL_RE = new RegExp(`github\\.com/(${SEG}/${SEG})/pull/([${DIGIT_CLASS}]+)`, "u");
const PR_KEY_RE = new RegExp(`^(${SEG}/${SEG})#([${DIGIT_CLASS}]+)(?=\\n?$)`, "u");
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

const or = (a: unknown, b: unknown) => (pyTruthy(a) ? a : b);
const valueError = (message: string) => new PyError("ValueError", message);

export type PrRef = [string, number | bigint, string];

/** Parse a PR reference from a dict, URL, or `owner/repo#123` string -> [repo, number, url]. */
export function parsePrRef(value: unknown): PrRef {
  if (isDict(value)) {
    const rawUrl = pyStrip(pyStr(or(pyGet(value, "url"), "")));
    const rawPr = pyStrip(pyStr(or(pyGet(value, "pr"), "")));
    const repo = pyStrip(pyStr(or(pyGet(value, "repo"), "")));
    const number = pyGet(value, "number");
    if (repo && number !== null) return validatedRef(repo, number, rawUrl);
    if (rawPr) return parsePrRef(rawPr);
    if (rawUrl) return parsePrRef(rawUrl);
    throw valueError("Provide repo + number, pr ('owner/repo#123'), or a GitHub PR url");
  }
  const text = pyStrip(pyStr(or(value, "")));
  let m = PR_URL_RE.exec(text);
  if (m) return validatedRef(m[1]!, pyToInt(m[2]), `https://github.com/${m[1]}/pull/${m[2]}`);
  m = PR_KEY_RE.exec(text);
  if (m) return validatedRef(m[1]!, pyToInt(m[2]), "");
  throw valueError("PR must be 'owner/repo#123' or a GitHub pull request URL");
}

function validatedRef(repo: string, number: unknown, _url = ""): PrRef {
  const slash = repo.indexOf("/");
  const name = slash < 0 ? "" : repo.slice(slash + 1);
  if (!REPO_RE.test(repo) || name === "." || name === ".." || name.includes("..")) {
    throw valueError(`Invalid repo ${pyReprAny(repo)}; expected 'owner/repo'`);
  }
  if (typeof number === "boolean") throw valueError("PR number must be a positive integer");
  let num: number | bigint;
  try {
    num = pyToInt(number);
  } catch (error) {
    if (error instanceof PyError && (error.type === "ValueError" || error.type === "TypeError")) {
      throw valueError("PR number must be a positive integer");
    }
    throw error;
  }
  if (num <= 0) throw valueError("PR number must be a positive integer");
  return [repo, num, `https://github.com/${repo}/pull/${num}`];
}
