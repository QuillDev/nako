/** Recorded group and loopback HTTP behavior. Local status requests a bounded transcript window; group leads and PR links store stable chat ids and resolve live sessions at the HTTP boundary. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./cases.ts";
import { dumpCase, runCase, setupCase, type Case } from "./run.ts";
import { pyJson } from "../../store/python.ts";
import { recorded } from "./recorded.ts";

/** Session -> chat map known to a parity case's FakeHub, for comparing stored chat_id rows. */
function caseChats(c: Case): Map<string, string> {
  const chats = new Map<string, string>();
  const add = (hub?: Case["hub"]) => {
    for (const row of hub?.sessions ?? []) if (typeof row.chat === "string") chats.set(row.id as string, row.chat);
    for (const row of hub?.archived ?? []) if (typeof row.chat_id === "string") chats.set(row.id as string, row.chat_id);
    for (const [k, v] of Object.entries(hub?.chats ?? {})) if (typeof v === "string") chats.set(k, v);
  };
  add(c.hub);
  for (const step of c.steps) if ("hub" in step) add(step.hub);
  return chats;
}

/** Drop `backend.chat_of` calls from a recorded step (ChatRefs caches immutable session -> chat mappings and also resolves PR links). */
function withoutChatOf(line: string): string {
  const entry = JSON.parse(line);
  if (!Array.isArray(entry.calls)) return line;
  entry.calls = entry.calls.filter((c: unknown[]) => c[0] !== "backend.chat_of");
  return pyJson(entry);
}

/** Rewrite Python's stored session ids in `chat_groups.lead_session` and `session_prs.session` to the chat ids Bun now persists. */
function expectChatStoredRows(raw: string, c: Case): string {
  const chats = caseChats(c);
  const dump = JSON.parse(raw) as { chat_groups: unknown[][]; session_prs: unknown[][] } & Record<string, unknown>;
  for (const row of dump.chat_groups) {
    // Groups created while the gateway is offline keep the raw lead id until migrated on connect.
    if (row[1] === "Offline") continue;
    const chat = typeof row[4] === "string" ? chats.get(row[4]) : undefined;
    if (chat) row[4] = chat;
  }
  for (const row of dump.session_prs) {
    const chat = typeof row[0] === "string" ? chats.get(row[0]) : undefined;
    if (chat) row[0] = chat;
  }
  return pyJson(dump);
}

test("the group and loopback routes answer as server.py and local_api.py do", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-groups-parity-"));
  try {
    const all = cases();
    const bunWork = join(root, "bun");
    const relative = (line: string, work: string) => line.replaceAll(work, ".");
    const answers = recorded<{ steps: string[]; rows: string }>("parity");
    expect(answers.length).toBe(all.length);
    const expected = answers.flatMap((answer, i) => answer.steps.map((line, j) => {
      const entry = JSON.parse(line);
      const step = all[i]!.steps[j];
      if (!step || !("path" in step) || !entry.calls.some((c: unknown[]) => c[0] === "open")) return withoutChatOf(line);
      const q = new URL(step.path, "http://fixture").searchParams;
      const bound = (name: string, fallback: number, min: number) => Math.max(min, Math.min(50, Number(q.get(name) ?? fallback)));
      const last = bound("last", 4, 1), tools = bound("tools", 0, 0);
      // The local response is unchanged. Invalid bounds now fail before reading the chat.
      entry.calls = entry.calls.flatMap((c: unknown[]) => c[0] !== "open" ? [c] :
        Number.isFinite(last + tools) ? [["threadStatus", c[1], last, tools]] : []);
      return withoutChatOf(pyJson(entry));
    }));
    const expectedRows = answers.map((answer, i) => expectChatStoredRows(answer.rows, all[i]!));
    const actual: string[] = [], actualRows: string[] = [];
    for (const [i, c] of all.entries()) {
      const where = join(bunWork, String(i));
      setupCase(c, where);
      actual.push(...(await runCase(i, c, where)).map((line) => withoutChatOf(relative(line, bunWork))));
      actualRows.push(dumpCase(where));
    }
    const differ = actual.flatMap((line, i) => (line === expected[i] ? [] : [{ case: all[JSON.parse(line).case]!.name, python: expected[i]?.slice(0, 1200), bun: line.slice(0, 1200) }]));
    const rows = actualRows.flatMap((line, i) => (line === expectedRows[i] ? [] : [{ case: all[i]!.name, python: expectedRows[i]?.slice(0, 800), bun: line.slice(0, 800) }]));
    console.log(`groups/loopback parity: ${all.length} cases, ${expected.length} steps, ${expected.length - differ.length} equal, stored rows ${all.length - rows.length}/${all.length} equal`);
    expect(actual.length).toBe(expected.length);
    expect(differ.slice(0, 8)).toEqual([]);
    expect(rows).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
