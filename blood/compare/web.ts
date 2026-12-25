/** Makes web pages, or reads them with the TypeScript: web.ts <compare binary>. Prints every page the two turn into different text. */
import "./offline.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { decodeEntities, htmlToMarkdown, parseDuckDuckGo } from "../../agent/src/tools/web.ts";
let seed = 7;
const pick = <T,>(xs: T[]): T => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return xs[(seed >> 8) % xs.length]!; };
const bits = ["<main>", "</main>", "<article class='a'>", "</article>", "<BODY id=x>", "</body>", "<title>", "</title>", "<title>A &amp; B</title>", "<!--", "-->", "<script>", "</script>", "<SCRIPT src=a>x<y</SCRIPT>", "<style>p{}</style>", "<nav>", "</nav>", "<header>", "</header>", "<head>", "</head>", "<form>f</form>",
  "<pre>", "</pre>", "<pre class=\"x\">a  &lt;b&gt;\n  c</pre>", "<h1>", "</h1>", "<h2 id='q'>Two <b>x</b></h2>", "<h3>", "</H3>", "<hr>", "<img src=a alt=\"pic &quot;\">", "<img data-alt='z'>", "<image alt='n'>", "<a href=\"/p?q=1&amp;r=2\">", "<a href='#top'>top</a>", "<a href = 'b c/é'>rel</a>", "<a href=\"javascript:x\">js</a>", "<a>", "</a>", "<a href=\"http://[bad\">bad</a>", "<a href=mailto:x>m</a>", "<a href='//h.example/../z'>s</a>", "<abbr>", "</abbr>",
  "<b>", "</b>", "<strong>", "</STRONG>", "<br>", "<BR />", "<br\u00a0/>", "<em>", "</em>", "<i>", "</i>", "<code>", "</code>", "<ul>", "<li>", "<li class=x>", "</li>", "</ul>", "<table><tr><td>", "</td><td>", "</td></tr></table>", "<p>", "</p>", "<div>", "</div>", "<p\n class=x>", "<", ">", "&", "&nbsp;", "&#39;", "&#x27;", "&#X1F600;", "&#55357;&#56832;", "&#55357;", "&#56832;x", "&copy;", "&AMP;", "&amp;lt;", "&#0;", "&#;", "&#xg;", "&#12a;", "&frac12;", "&a1b;", "\n", "\n\n", "\n \n\t\n", " ", "  ", "\t", "\r\n", "\u00a0", "\u2028", "\u3000", "\ufeff", "é", "ſ", "K", "😀", "word", "two words", "```", "*", "_a_", "|",
  "<div class=\"result x\">", "<div class='result'>", "<div id=a class=\"links results\">", "<a rel=\"n\" class=\"result__a\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F%3Fq%3D%C3%A9&amp;rut=1\">T <b>x</b></a>", "<a class=\"result__a\" href=\"https://duckduckgo.com/y.js?ad\">ad</a>", "<a class=\"result__a\" href=\"https://b.example/\">B &amp; C</a>", "<a class=\"result__snippet\" href=\"x\">about <b>it</b></a>", "<td class='result__snippet'>q</td>", "<div class=\"result__snippet\">d</div>"];
const pages: string[] = ["", "plain text", "<html><body><p>one</p></body></html>"];
for (let i = 0; i < 6000; i++) pages.push(Array.from({ length: 1 + (seed >> 5) % 28 }, () => pick(bits)).join(""));
const dir = mkdtempSync("/tmp/nako-web-"), file = `${dir}/pages.jsonl`;
const bases = ["http://site.example/dir/page?x=1", "https://b.example", "http://u:p@h.example:8080/a/b/"];
const cases = pages.map((html, i) => [html, bases[i % 3]!] as const);
writeFileSync(file, cases.map(c => JSON.stringify(c)).join("\n") + "\n");
// A character code past the last one, or a broken escape, makes the TypeScript throw.
const read = (f: () => unknown) => { try { return f(); } catch { return "threw"; } };
const ran = Bun.spawnSync([process.argv[2]!, "web", file]);
rmSync(dir, { recursive: true });
const lines = ran.stdout.toString().split("\n").filter(Boolean);
if (lines.length !== cases.length) { console.log("DIFFERENT:", cases.length, "pages,", lines.length, "answers", ran.stderr.toString().slice(-800)); process.exit(1); }
let bad = 0;
cases.forEach(([html, base], i) => {
  const page = read(() => htmlToMarkdown(html, base)) as any;
  const want = JSON.stringify([page.title, page.markdown, decodeEntities(html), read(() => parseDuckDuckGo(html, 50))].map(v => typeof v === "string" ? v.toWellFormed() : v));
  if (want !== JSON.stringify(JSON.parse(lines[i]!)) && ++bad <= 6) console.log(JSON.stringify(html), "\n   ts   ", want, "\n   blood", lines[i]);
});
console.log(cases.length, "pages,", bad, "different");
process.exit(bad ? 1 : 0);
