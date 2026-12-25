/**
 * Made-up markdown with the Slack messages TypeScript turns it into, for main.blood to check.
 *
 * Run from blood/, after `bun install` in agent/ and portal/server/:
 *   bun compare_access/slack_text.ts /tmp/slack-text.jsonl 4000 && blood run --release nako_compare_access.main -- /tmp/slack-text.jsonl
 */
import "../compare/offline.ts";
import { writeFileSync } from "node:fs";
import { load } from "./checkout.ts";
const { slackMentions, slackPosts } = await load("portal/server/gateway/modules/slack/transport.ts");
const { saysName } = await load("portal/server/gateway/transports/slack-names.ts");

// mulberry32
let seed = 23;
function rnd() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const many = (n: number, f: () => string, sep = "") => Array.from({ length: Math.floor(rnd() * n) + 1 }, f).join(sep);
const NAMES = { UALPHA123: "Robin Lee", UBETA4567: "zoë" };
const WORDS = ["hi", "a b", "x.", "é", "😀", "nako", "Nako's", "nakoé", "**", "*", "***", "`", "```", "~~", "_", "|", "\\|", "[", "](", ")", "!", "<", ">", "@", "\n", "\n\n", "  ", "\t", "\r\n", "1.", "#", "# ", "$1", "\u00a0"];
const INLINE = ["**bold**", "**bold.**", "*it*", "* it *", "***both***", "~~gone~~", "`a*b*`", "[label](https://x.test/a_(b))", "[l](<https://x.test>)", "![img](https://x.test/i.png)", "[**b**](u)",
  "<https://x.test|x>", "<!here>", "<@UALPHA123> (Robin Lee)", "<@UALPHA123> (@robin lee)", "<@UALPHA123> (Other)", "@Robin (UALPHA123)", "@UBETA4567", "a@UBETA4567x", "<@UBETA4567> (ZOË)", "@short (U1)", "**a** and **b**", "2 * 3 * 4"];
const CELLS = ["1", "$1,234.50", "(12%)", "-3", "€5", "text", "", " ", "**b**", "`c`", "a\\|b", "[l](u)", "1,23", "é", "+", "."];
const row = (n: number) => `${rnd() < .8 ? "|" : ""}${Array.from({ length: n }, () => ` ${pick(CELLS)} `).join("|")}${rnd() < .8 ? "|" : ""}`;
function table() {
  const n = 1 + Math.floor(rnd() * 4), wide = rnd() < .04 ? 21 : n;
  const length = rnd() < .04 ? 101 : Math.floor(rnd() * 5);
  return [row(wide), `|${Array.from({ length: rnd() < .1 ? wide + 1 : wide }, () => pick(["---", ":--", "--:", ":-:", " - "])).join("|")}|`, ...Array.from({ length }, () => row(pick([wide, wide, n])))].join("\n");
}
const line = () => many(6, () => pick([() => pick(WORDS), () => pick(INLINE), () => pick(INLINE)])(), pick(["", " "]));
const block = () => pick([line, line, line, () => `${"#".repeat(1 + Math.floor(rnd() * 7))} ${line()}`, () => `\`\`\`${pick(["", "ts", "ts x"])}\n${line()}\n${rnd() < .3 ? table() : ""}\n${rnd() < .8 ? "```" : ""}`, table,
  () => pick(["word ", "nospace", "l1\n", "é"]).repeat(1 + Math.floor(rnd() * (rnd() < .1 ? 2500 : 20)))])();
const out: string[] = [];
for (let n = 0; n < Number(process.argv[3] ?? 4000); n++) {
  const text = many(5, block, "\n");
  const names = pick([["nako"], ["nako", "zoë"], ["c++", "x."], ["a b"], []]);
  const posts = slackPosts(slackMentions(text, new Map(Object.entries(NAMES)))).map(p => [p.text, p.blocks ?? []]);
  out.push(JSON.stringify({ kind: "slack_text", kv: [], text, names, want: [JSON.stringify(posts), String(saysName(text, names))] }));
}
writeFileSync(process.argv[2]!, out.join("\n"));
console.log(out.length, "cases");
