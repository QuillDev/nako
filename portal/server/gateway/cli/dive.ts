/** CLI reader for saved Dive call logs. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getRootHome } from "../../../../agent/src/config/index.ts";
import { fail, printTable } from "./helpers.ts";

type Entry = { at: string; kind: string; data?: unknown };
type Fields = Record<string, unknown>;

const fields = (data: unknown): Fields => typeof data === "object" && data !== null ? data as Fields : {};
const time = (ms: number) => new Date(ms).toISOString().slice(11, 23);

function read(file: string): Entry[] {
  return readFileSync(file, "utf8").split("\n").flatMap(line => {
    // A crash can cut the last line short.
    try { return line ? [JSON.parse(line) as Entry] : []; } catch { return []; }
  });
}

/** The most specific reason a call ended: the app's, then the server's, then Dive's. */
function reason(entries: Entry[]): string {
  const last = (kind: string) => entries.findLast(e => e.kind === kind)?.data;
  const parts = [fields(last("app")).reason, fields(last("closed")).reason, last("end_reason")].filter(Boolean);
  return parts.length ? parts.join(" / ") : entries.some(e => e.kind === "ended") ? "not recorded" : "still open or cut off";
}

/** Log rows in time order. The app's own events arrive in one report, so place each at its time. */
function timeline(entries: Entry[]) {
  const rows = entries.flatMap(({ at, kind, data }) => {
    const sent = Date.parse(at);
    if (kind !== "app") return [{ at: sent, kind, text: typeof data === "string" ? data : JSON.stringify(data) ?? "" }];
    const { events, ...report } = fields(data);
    const seen = (events as { ago: number; text: string }[]).map(e => ({ at: sent - e.ago, kind: "app", text: e.text }));
    return [...seen, { at: sent, kind: "app", text: JSON.stringify(report) }];
  });
  return rows.toSorted((a, b) => a.at - b.at);
}

export function diveCommand(args: string[]): void {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { full: { type: "boolean" }, limit: { type: "string" } } });
  const [action = "list", name] = positionals;
  const dir = join(getRootHome(), "dive-calls");
  const files = existsSync(dir) ? readdirSync(dir).filter(file => file.endsWith(".jsonl")).toSorted() : [];
  if (action === "list") {
    const shown = files.toReversed().slice(0, Number(values.limit ?? 20));
    printTable([["CALL", "LENGTH", "WHY IT ENDED"], ...shown.map(file => {
      const entries = read(join(dir, file));
      const ms = Date.parse(entries.at(-1)?.at ?? "") - Date.parse(entries[0]?.at ?? "");
      return [file.replace(".jsonl", ""), `${Math.round((ms || 0) / 1000)}s`, reason(entries)];
    })]);
    return;
  }
  if (action !== "show") fail("Use: dive list | show [<call>] [--full]");
  const matches = name ? files.filter(file => file.includes(name)) : files.slice(-1);
  if (matches.length !== 1) fail(matches.length ? "More than one call matches. Use more of its name." : "No saved call matches.");
  const entries = read(join(dir, matches[0]!));
  console.log(`Why it ended: ${reason(entries)}\n`);
  // Dive streams each action in many small pieces. The results and `input` rows cover them.
  const rows = timeline(entries).filter(row => values.full || row.kind !== "from_dive");
  printTable([["TIME (UTC)", "KIND", "WHAT"], ...rows.map(row => [time(row.at), row.kind, values.full ? row.text : row.text.slice(0, 200)])]);
}
