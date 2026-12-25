/** Compares session_search in both versions on one made-up database: bun compare/sessions.ts <compare binary>. */
import "./offline.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { registerBuiltinTools } from "../../agent/src/tools/core.ts";
import { ToolRegistry } from "../../agent/src/tools/registry.ts";
import { createSessionTools } from "../../agent/src/tools/sessions.ts";

const top = mkdtempSync(join(tmpdir(), "nako-sessions-")), path = join(top, "nako.db"), db = await openDatabase(path), store = new SessionStore(db);
let at = 1000;
const chat = async (options: object, ...said: [string, string | null, object?][]) => {
  const s = await store.createSession({ source: "portal", userId: "owner", ...options } as any);
  for (const [role, content, more] of said) await store.appendMessage({ sessionId: s.id, role, content, timestamp: at++, ...more } as any);
  return s.id;
};
const image = JSON.stringify({ content: [{ type: "text", text: "source: poster.png" }, { type: "image", mimeType: "image/png", base64: "QUJD" }] });
const ids = {
  mine: await chat({ chatId: "mine", title: "Poster talk" }, ["user", "How do I print the poster?"], ["assistant", null, { toolCalls: "[]" }], ["tool", image, { toolName: "vision_analyze", toolCallId: "a" }], ["tool", '{"content":[{"type":"file"}]}'],
    ["assistant", `poster ${"é😀 ".repeat(9000)}end`], ["assistant", "Use thick paper for the poster."], ["user", ""]),
  untitled: await chat({ chatId: "untitled" }, ["user", `${"filler words here. ".repeat(40)}the poster "quoted" part`]),
  archived: await chat({ chatId: "old", title: "Old" }, ["user", "archived poster"]),
  slack: await chat({ source: "slack", chatId: "C1:guest", userId: "UMATE" }, ["user", "poster from Slack"]),
  temporary: await chat({ chatId: "secret", temporary: true }, ["user", "temporary poster"]),
  machine: await chat({ chatId: "machine-7" }, ["assistant", "poster on a private screen"]),
  google: await chat({ chatId: "google-private-1" }, ["user", "poster in private mail"]),
  dive: await chat({ chatId: "skydive-1" }, ["user", "poster dive"]),
  member: await chat({ chatId: "ann", userId: "member", accountId: "ann" }, ["user", "poster of a member"]),
  stray: await chat({ chatId: "stray", userId: "member" }, ["user", "poster of a stray member"]),
};
await db.db.updateTable("sessions").set({ archived: 1 }).where("id", "=", ids.archived).execute();
await db.db.updateTable("messages").set({ active: 0 }).where("content", "=", "How do I print the poster?").execute();
const reads = Object.values(ids).flatMap(id => [["default", ""], ["default", "secret"], ["ann", "ann"]].map(([account, from]) => [{ session_id: id }, account, from]));
const cases: any[] = [...reads, ...[[1, 0], [2, 1], [3, 4], [2, 5], [5, 7], [100, 6]].map(([limit, offset]) => [{ session_id: ids.mine, limit, offset }, "default", ""]),
  ...[["default", ""], ["default", "secret"], ["ann", ""]].map(([account, from]) => [{ query: "poster" }, account, from]),
  ...[{ query: "POSTER print" }, { query: "poster", include_archived: false }, { query: "poster", limit: 2 }, { query: 'poster "quoted"' }, { query: "nothing here" }, { query: "  " }, { query: "poster*" }, {}, { session_id: "", query: "thick" }, { session_id: "nobody" }].map(args => [args, "default", ""])];
const registry = new ToolRegistry(); registerBuiltinTools(registry, createSessionTools(store));
const filled = cases.map(([args, ...rest]) => [{ limit: 20, offset: 0, include_archived: true, ...args }, ...rest]), ts: unknown[] = [];
for (const [args, accountId, chatId] of filled) ts.push(await registry.call("session_search", args, { sessionId: "now", accountId, chatId, rootHome: top, cwd: top } as any));
await db.close(); writeFileSync(join(top, "cases.json"), JSON.stringify(filled));
const run = spawnSync(process.argv[2]!, ["sessions", join(top, "cases.json"), path], { encoding: "utf8", maxBuffer: 1e8 }), blood = run.stdout.trim().split("\n").map(l => JSON.parse(l)[0]);
let bad = 0;
if (run.status || blood.length !== ts.length) { bad++; console.log("Blood stopped early", run.status, blood.length, run.stderr.slice(-800)); }
else ts.forEach((want, i) => { if (JSON.stringify(want) !== JSON.stringify(blood[i])) { bad++; console.log(i, JSON.stringify(filled[i]), "\n   ts   ", JSON.stringify(want).slice(0, 700), "\n   blood", JSON.stringify(blood[i]).slice(0, 700)); } });
const found = ts.filter((r: any) => r.results?.length || r.messages?.length).length;
rmSync(top, { recursive: true, force: true }); console.log(ts.length, "results,", found, "with chats in them,", bad, "different"); process.exit(bad ? 1 : 0);
