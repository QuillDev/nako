/** The Bun half of the overview parity check: runs the same cases as driver.py through the port and
 * prints each result the way driver.py does (Python's json.dumps text), so the two compare as strings. */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PyCrash, PyFloat, PyLibraryValueError, PyValueError, compareStr, isDict, pyJsonDumps } from "../../transcript/py.ts";
import { SqliteError } from "../db.ts";
import * as off from "../offline.ts";
import * as go from "../overview.ts";

export type Call = { fn: string; args?: unknown[]; kwargs?: Record<string, unknown>; home?: string; timed?: boolean };
type Fixture = { path: string; mode?: number } & (
  { kind: "dir" } | { kind: "file"; hex?: string; text?: string } |
  { kind: "symlink"; target: string } | { kind: "sqlite"; sql: string }
);
export type Case = Call | { name?: string; scenario: { root: string; fixture: Fixture[]; steps: Call[] } };

class World {
  now = 0;
  clockCalls = 0;
  home: unknown = null;
  inspector: go.GroupInspector | null = null;
  offline: off.Offline | null = null;
  holders: Bun.Subprocess<"pipe", "pipe", "inherit">[] = [];
  clock = () => {
    this.clockCalls++;
    return this.now;
  };
}

function sql(path: string, statements: string) {
  using db = new Database(path);
  db.exec(statements);
}

export function buildFixtures(cases: Case[]) {
  const mask = process.umask(0o022);
  try {
    for (const c of cases) {
      if (!("scenario" in c)) continue;
      const { root, fixture } = c.scenario;
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      for (const entry of fixture) {
        mkdirSync(dirname(entry.path), { recursive: true });
        if (entry.kind === "dir") mkdirSync(entry.path, { recursive: true });
        else if (entry.kind === "file") writeFileSync(entry.path, entry.hex === undefined ? (entry.text ?? "") : Buffer.from(entry.hex, "hex"));
        else if (entry.kind === "symlink") symlinkSync(entry.target, entry.path);
        else sql(entry.path, entry.sql);
        if (entry.mode !== undefined) chmodSync(entry.path, entry.mode);
      }
    }
  } finally {
    process.umask(mask);
  }
}

async function hold(world: World, args: unknown[]) {
  const holder = Bun.spawn([process.execPath, join(import.meta.dir, "hold.ts"), ...(args as string[])], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  if (new TextDecoder().decode(value).trim() !== "ready") throw new Error("holder did not start");
  reader.releaseLock();
  world.holders.push(holder);
}
async function release(world: World) {
  for (const holder of world.holders) {
    await holder.stdin.end();
    await holder.exited;
  }
  world.holders = [];
}

const kwargs = (kw: Record<string, unknown>) => kw;
const FUNCTIONS: Record<string, (a: unknown[], kw: Record<string, unknown>, call: Call) => unknown> = {
  preview_hosts_for: (a) => go.previewHostsFor(a[0]),
  pull_requests: (a) => go.pullRequests(a[0]),
  preview_links: (a, kw) => go.previewLinks(a[0], a[1], a.length > 2 ? a[2] : "exclude" in kw ? kw.exclude : []),
  tool_places: (a) => go.toolPlaces(a[0]),
  checkout_branch: (a, _kw, call) => go.checkoutBranch(a[0], call.home),
  clean_snippet: (a, kw) => (a.length > 1 || "limit" in kw ? go.cleanSnippet(a[0], (a[1] ?? kw.limit) as number) : go.cleanSnippet(a[0])),
  classify_thread: (_a, kw) => go.classifyThread(kwargs(kw) as go.Classify),
  is_background_thread: (_a, kw) => go.isBackgroundThread(kw as never),
  tail_info: (a) => go.tailInfo(a[0] as never),
  sort_threads: (a) => go.sortThreads(a[0]),
  summarize_counts: (a) => go.summarizeCounts(a[0]),
  with_results: (a) => off.withResults(a[0], a[1]),
  original_user_messages: (a) => off.originalUserMessages(a[0] as string, a[1] as never),
  homes: (a) => off.homes(a[0]),
  raw_thread: (a) => off.rawThread(a[0], a[1]),
  context: (a) => off.context(a[0]),
  lineage: (a) => off.lineage(a[0], a[1]),
};

async function step(world: World, c: Call): Promise<unknown> {
  const a = c.args ?? [], kw = { ...(c.kwargs ?? {}) };
  switch (c.fn) {
    case "now":
      world.now = a[0] as number;
      return null;
    case "home":
      world.home = a[0];
      return null;
    case "sql":
      sql(a[0] as string, a[1] as string);
      return null;
    case "hold":
      await hold(world, a);
      return null;
    case "release":
      await release(world);
      return null;
    case "clock_calls":
      return world.clockCalls;
    case "Inspector": {
      const home = kw.callable ? () => world.home : kw.home;
      world.inspector = new go.GroupInspector(home, { previewHosts: kw.preview_hosts ?? [], ownHosts: kw.own_hosts ?? [], clock: world.clock });
      return null;
    }
    case "Inspector.inspect_chats": {
      const found = world.inspector!.inspectChats(a[0] as unknown[], kw as go.InspectOptions);
      return Object.fromEntries([...found].map(([k, v]) => [k as string, v]));
    }
    case "Inspector.available":
      return world.inspector!.available;
    case "Inspector.state":
      return world.inspector!.state;
    case "Inspector.reset":
      world.inspector!.reset();
      return null;
    case "Offline":
      world.offline = new off.Offline(kw.callable ? () => world.home : kw.home);
      return null;
    case "Offline.home":
      return world.offline!.home;
    case "Offline.thread":
      return world.offline!.thread(a[0]);
    case "Offline.chat_of":
      return world.offline!.chatOf(a[0]);
    case "Offline.title_of":
      return world.offline!.titleOf(a[0]);
    case "Offline.search_sessions":
      return world.offline!.searchSessions(a[0]);
  }
  return FUNCTIONS[c.fn]!(a, kw, c);
}

/** driver.py's norm(): tuples are lists, sets sorted lists, bytes `{"bytes": hex}`. */
function norm(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof PyFloat) return value;
  if (typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString("hex") };
  if (value instanceof Set) return [...value].map(norm).sort((x, y) => compareStr(String(x), String(y)));
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, norm(v)]));
  if (Array.isArray(value)) return value.map(norm);
  if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, norm(v)]));
  return value;
}

async function call(world: World, c: Call): Promise<Record<string, unknown>> {
  const started = performance.now();
  let out: Record<string, unknown>;
  try {
    out = { ok: norm(await step(world, c)) };
  } catch (error) {
    if (error instanceof SqliteError) out = { error: error.type, message: error.message };
    else if (error instanceof PyLibraryValueError) out = { error: "ValueError", library: true };
    else if (error instanceof PyValueError) out = { error: "ValueError", message: error.message };
    else if (error instanceof PyCrash) out = { error: "crash" };
    else out = { error: "bun", message: String(error) };
  }
  if (c.timed) out.seconds = Math.trunc((performance.now() - started) / 1000);
  return out;
}

const dumps = (value: unknown) => pyJsonDumps(value);

/** One result line per case, as driver.py prints them. */
export async function runCases(cases: Case[]) {
  process.umask(0o022);
  const out: string[] = [];
  for (const c of cases) {
    if ("scenario" in c) {
      const world = new World();
      const cwd = process.cwd();
      process.chdir(c.scenario.root);
      const steps: unknown[] = [];
      try {
        for (const s of c.scenario.steps) steps.push(await call(world, s));
      } finally {
        await release(world);
        process.chdir(cwd);
      }
      out.push(dumps({ steps }));
    } else out.push(dumps(await call(new World(), c)));
  }
  return out;
}
