import { afterEach, expect, spyOn, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest } from "../src/agent/runtime.ts";
import { openDatabase } from "../src/db/database.ts";
import { PlatformLog } from "../src/db/platform-log.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { SnapshotStore } from "../src/db/snapshots.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { teamSourceTools } from "../src/tools/team-sources.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture(text = "", source = "slack") {
  const rootHome = mkdtempSync(join(tmpdir(), "team-sources-"));
  cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }));
  const database = await openDatabase(":memory:");
  cleanup.push(() => database.close());
  const store = new SessionStore(database);
  const accountId = source === "portal" ? "reader" : "default";
  const session = await store.createSession({ source, chatId: "C1", userId: source === "portal" ? "member" : "U1", accountId });
  const request: TurnRequest = {
    rootHome, session, accountId, text, signal: new AbortController().signal, attachments: [], history: [],
    slackEvent: { team: "T1", bot: "B1", ts: "123.4", length: text.length, internal: true },
    platformMessage: { id: "123.4", workspace: "T1", bot: "B1", text },
  };
  const config = { slack: { team_workspace: true, team_skills: ["packing", "linked", "alias", "hardlink", "private"] } };
  const start = () => {
    const tools = new ToolRegistry();
    tools.registerAll(teamSourceTools(request, config, database));
    return (name: string, args: unknown) => tools.call(name, args, { sessionId: session.id, restricted: true, accountId, rootHome: "", cwd: "" });
  };
  return { rootHome, request, start, store, database };
}

test("teammates can discover and load only separately published skill text, never private skills or linked files", async () => {
  const { rootHome, start } = await fixture("", "portal");
  const put = (base: string, name: string, description: string) => {
    const dir = join(rootHome, base, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\nauthor: private author\n---\nWrap in paper.`);
    return dir;
  };
  const packing = put("team-skills", "packing", "How to pack");
  writeFileSync(join(packing, "notes"), "private example");
  put("team-skills", "unstaged", "Not approved");
  put("skills", "private", "Personal routine");
  const owner = put("skills", "linked", "Personal routine");
  symlinkSync(owner, join(rootHome, "team-skills", "linked"));
  for (const name of ["alias", "hardlink"]) {
    const dir = join(rootHome, "team-skills", name);
    mkdirSync(dir);
    const original = put("skills", name, "Personal routine");
    (name === "alias" ? symlinkSync : linkSync)(join(original, "SKILL.md"), join(dir, "SKILL.md"));
  }
  const call = start();
  expect(await call("skills_list", {})).toEqual({ skills: [{ name: "packing", description: "How to pack" }] });
  const skill = JSON.stringify(await call("skill_view", { name: "packing" }));
  expect(skill).toContain("Wrap in paper");
  expect(skill).not.toContain(rootHome);
  expect(skill).not.toContain("private author");
  for (const name of ["private", "linked", "alias", "hardlink", "unstaged", "../skills/private"]) {
    expect(await call("skill_view", { name })).toHaveProperty("error");
  }
  expect(await call("skill_view", { name: "packing", file_path: "notes" })).toHaveProperty("error");
});

test("Slack finds published copies and live same-conversation excerpts, never the raw log, later edits or chat history", async () => {
  const { request, database, start, store, rootHome } = await fixture();
  const log = new PlatformLog(store);
  const snapshots = new SnapshotStore(database);
  const item = { source: "slack", channel: "C2", id: "1.0" } as const;
  const event = { platform: "slack", channel: item.channel, messageId: item.id, raw: { channel_type: "channel" } };
  await log.record({ ...event, kind: "message", text: "Shipping by rail" });
  await snapshots.share(rootHome, { ...item, published: true });
  await log.record({ ...event, kind: "edited", text: "Shipping private edit" });
  await log.record({ ...event, kind: "message", messageId: "2.0", text: "Shipping unpublished" });
  await store.appendMessage({ sessionId: request.session.id, role: "tool", content: "Shipping private tool data" });
  request.slackEvent!.workspace = { channel: "C1", user: "U1", verify: async () => true };
  request.slackEvent!.teamHistory = async () => [{ text: "Shipping on Friday", link: "https://slack.com/archives/C1/p12000000" }];
  const call = start();
  const query = { query: "shipping" };
  const result = JSON.stringify(await call("search_context", query));
  expect(result).toContain("Shipping by rail");
  expect(result).toContain("Shipping on Friday");
  expect(result).not.toMatch(/C2|private|unpublished/);
  await snapshots.share(rootHome, { ...item, published: false });
  expect(JSON.stringify(await call("search_context", query))).not.toContain("by rail");
  expect(await call("search_context", { ...query, sql: "SELECT * FROM messages" })).toHaveProperty("error");
});

test("public search and extraction use only fresh links and pinned public addresses, without cookies, redirects or provider keys", async () => {
  const blocked = ["https://localhost/page", "https://0x7f000001", "https://[::ffff:10.0.0.1]/", "https://169.254.169.254/",
    "https://mixed.example.test/", "https://docs.example.test/?X-Amz-Signature=secret", "https://user:pass@docs.example.test/", "https://docs.example.test:8443/", "file:///etc/hosts"];
  const { request, start } = await fixture([...blocked, "<https://docs.example.test/start|start>"].join(" "));
  request.text = `Earlier: https://docs.example.test/private\n${request.text}`;
  const external = { address: "8.8.8.8", family: 4, ttl: 0 } as const;
  const dns = spyOn(Bun.dns, "lookup").mockImplementation(async host => host === "mixed.example.test"
    ? [external, { ...external, address: "10.0.0.1" }] : [external]);
  const received: string[] = [];
  const network = spyOn<{ fetch: (url: URL, init: BunFetchRequestInit) => Promise<Response> }, "fetch">(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      const headers = new Headers(init.headers);
      const host = headers.get("host");
      received.push(`${url.origin} ${host} ${url.pathname} ${headers.get("authorization")} ${headers.get("cookie")} ${init.proxy} ${init.redirect}`);
      const html = host === "html.duckduckgo.com" && url.searchParams.get("q") === "packing advice"
        ? '<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.test%2Fguide">Packing guide</a></div>'
        : `<script>tracking</script><p>Use paper: ${url.pathname}</p>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    });
  cleanup.push(() => { dns.mockRestore(); network.mockRestore(); });
  const call = start();
  const extract = (urls: string[]) => call("web_extract", { urls });
  const guide = "https://docs.example.test/guide";
  for (const url of [...blocked, "https://docs.example.test/private", guide]) await extract([url]);
  await call("web_search", { query: "https://docs.example.test/?token=private" });
  expect(received).toEqual([]);
  expect(JSON.stringify(await call("web_search", { query: "packing advice" }))).toContain(guide);
  const pages = JSON.stringify(await extract([guide, "https://docs.example.test/start"]));
  expect(pages).toContain("Use paper: /guide");
  expect(pages).toContain("Use paper: /start");
  expect(pages).not.toContain("tracking");
  expect(received.toSorted()).toEqual([
    "https://8.8.8.8 docs.example.test /guide null null false error",
    "https://8.8.8.8 docs.example.test /start null null false error",
    "https://8.8.8.8 html.duckduckgo.com /html/ null null false error",
  ]);
});
