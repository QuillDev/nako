import { z } from "zod";
import { pinnedDestination, validateMemberUrl } from "../providers/member-http.ts";
import { defineTool } from "./registry.ts";
import { decodeEntities, parseDuckDuckGo } from "./web.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const TYPES = new Set(["text/plain", "text/markdown", "text/html", "application/xhtml+xml", "application/json"]);

function publicLink(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || value.length > 2048) return;
  url.hash = "";
  for (const key of url.searchParams.keys()) {
    if (/token|secret|auth|password|signature|credential|session|^sig$|key$/i.test(key)) return;
  }
  try {
    validateMemberUrl(url.origin);
    return url.href;
  } catch { return; }
}

// No browser state, owner search providers, redirects, downloads to disk or helper programs.
async function load(value: string, turn: AbortSignal) {
  const signal = AbortSignal.any([turn, AbortSignal.timeout(12_000)]);
  const target = new URL(value);
  const { url, headers, tls } = await pinnedDestination(target.origin, signal);
  url.pathname = target.pathname;
  url.search = target.search;
  headers.set("accept-encoding", "identity");
  headers.set("user-agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36");
  const res = await fetch(url, { headers, tls, signal, proxy: false, redirect: "error", verbose: false, decompress: false });
  const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!res.ok || !res.body || !type || !TYPES.has(type) || (res.headers.get("content-encoding") ?? "identity") !== "identity") {
    await res.body?.cancel();
    throw Error();
  }
  const buffer = Buffer.alloc(MAX_BYTES);
  let bytes = 0;
  for await (const chunk of res.body) {
    if (bytes + chunk.length > MAX_BYTES) throw Error();
    buffer.set(chunk, bytes);
    bytes += chunk.length;
  }
  return { html: type === "text/html" || type === "application/xhtml+xml", text: buffer.toString("utf8", 0, bytes) };
}

// Use a streaming parser for arbitrary third-party HTML, not a sequence of backtracking regexes.
function readableText(html: string) {
  const text = new HTMLRewriter().on("*", {
    element(el) {
      if (/^(script|style|noscript|svg|nav|footer|iframe|template|form)$/.test(el.tagName)) el.remove();
      else {
        if (/^(p|div|li|tr|h[1-6]|br|article|section)$/.test(el.tagName)) el.before("\n");
        el.removeAndKeepContent();
      }
    },
  }).onDocument({ comments(c) { c.remove(); }, doctype(d) { d.remove(); } }).transform(html);
  return decodeEntities(text).replaceAll(/\n+/g, "\n").trim();
}

export function teamWebTools(text: string, signal: AbortSignal) {
  // Turn-local provenance. Don't let a web page or history invent an outbound request.
  const links = new Set<string>();
  for (const [raw] of text.matchAll(/https:\/\/[^\s<>|"`]+/gi)) {
    if (raw.length > 2048) continue;
    const link = publicLink(raw.replace(/[),.]+$/, "").replaceAll("&amp;", "&"));
    if (link) links.add(link);
  }
  return [
    defineTool({
      name: "web_search",
      description: "Search DuckDuckGo for public information only. Never submit private or internal data.",
      parameters: z.strictObject({ query: z.string().trim().min(1).max(300), limit: z.int().min(1).max(10).default(5) }),
      execute: async ({ query, limit }) => {
        // Search takes public terms, not full URLs, pasted credentials or opaque tokens.
        if (/:\/\/|@|[\r\n]|[\w-]{40}|(?:password|token|secret|api[_-]?key)\s*[:=]|bearer\s+\S+/i.test(query)) {
          return { error: "Use short public search terms only" };
        }
        try {
          const page = await load(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, signal);
          const web = parseDuckDuckGo(page.text, limit).flatMap(result => {
            const url = publicLink(result.url);
            if (!url) return [];
            links.add(url);
            return [{ url, title: result.title.slice(0, 300), description: result.description.slice(0, 800) }];
          });
          if (!web.length && /anomaly-modal|challenge-form/i.test(page.text)) return { error: "Public search unavailable" };
          return { provider: "duckduckgo", data: { web } };
        } catch { return { error: "Public search unavailable" }; }
      },
    }),
    defineTool({
      name: "web_extract",
      description: "Read public HTTPS text or HTML directly linked in the current request or returned by web_search this turn. No redirects, signed URLs or files.",
      parameters: z.strictObject({ urls: z.array(z.string().max(2048)).min(1).max(5), char_limit: z.int().min(2000).max(15000).default(15000) }),
      execute: async ({ urls, char_limit }) => ({ results: await Promise.all(urls.map(async input => {
        const url = publicLink(input);
        if (!url || !links.has(url)) return { error: "Use a public HTTPS link from the current request or search results" };
        try {
          const page = await load(url, signal);
          const body = page.html ? readableText(page.text) : page.text;
          return { url, content: body.slice(0, char_limit), truncated: body.length > char_limit };
        } catch { return { error: "Public page unavailable" }; }
      })) }),
    }),
  ];
}
