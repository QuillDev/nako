// Parity with the Python store: the same cases (cases.json) run through store.py (parity_driver.py)
// and store.ts, each on its own copy of the same starting file, and the results, every table, the
// schema and the pragmas must be equal. Needs portal/.venv (scripts/setup.sh).
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PyFloat, pyFloat, pyParse, StoreError, type PyValue } from "./python.ts";
import { NON_PRINTABLE } from "./unicode.ts";
import { Store } from "./store.ts";

const here = import.meta.dir;
const python = resolve(here, "../../.venv/bin/python");
const driver = join(here, "parity_driver.py");
const casesPath = join(here, "cases.json");
const BASE = 1764633600.25, STEP = 0.5;

type Op = { op: string; args?: PyValue[]; kwargs?: Map<string, PyValue>; seconds?: number };
type Scenario = { name: string; ops: Op[]; seed_sql?: string; seed_ops?: Op[] };

function plain(value: unknown): unknown {
  if (value instanceof Map) {
    if (value.size === 1 && value.has("$bytes")) return Uint8Array.from(Buffer.from(value.get("$bytes") as string, "hex"));
    return new Map([...value].map(([k, v]) => [k, plain(v)]));
  }
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

const cases = plain(pyParse(await Bun.file(casesPath).text())) as Map<string, unknown>;
const scenarios = (cases.get("scenarios") as Map<string, unknown>[]).map(s => ({
  name: s.get("name"), ops: s.get("ops"), seed_sql: s.get("seed_sql"), seed_ops: s.get("seed_ops"),
}) as unknown as Scenario).map(s => ({
  ...s,
  ops: (s.ops as unknown as Map<string, unknown>[]).map(o => ({
    op: o.get("op"), args: o.get("args"), kwargs: o.get("kwargs"), seconds: o.get("seconds"),
  }) as Op),
}));

function py(...args: string[]): unknown {
  const out = Bun.spawnSync([python, "-I", driver, ...args], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`parity_driver ${args[0]} failed: ${out.stderr.toString()}`);
  return JSON.parse(out.stdout.toString());
}

/** The same tagged JSON parity_driver.encode prints. */
function encode(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("hex") };
  if (typeof value === "bigint") return { $int: value.toString() };
  if (value instanceof PyFloat) return { $float: pyFloat(value.value) };
  if (typeof value === "number") return Number.isInteger(value) ? { $int: String(value) } : { $float: pyFloat(value) };
  if (Array.isArray(value)) return value.map(encode);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value as object);
  return { $dict: entries.map(([k, v]) => [k, encode(v)]) };
}

class World {
  calls = 0;
  offset = 0;
  urlsafe = 0;
  hex = 0;
  clock = () => BASE + this.offset + STEP * this.calls++;
  tokenUrlsafe = (n: number) => `tok${n}-${++this.urlsafe}`;
  tokenHex = (n: number) => (++this.hex).toString(16).padStart(n * 2, "0");
}

const kw = (kwargs: Map<string, PyValue> | undefined) => Object.fromEntries(kwargs ?? []);
type Call = (s: Store, a: PyValue[], k: Record<string, PyValue>) => unknown;
const str = (v: PyValue) => v as string, num = (v: PyValue) => v as number;
// Python method -> the port, with Python's positional and keyword arguments mapped onto it.
const CALLS: Record<string, Call> = {
  has_credentials: s => s.hasCredentials(),
  add_credential: (s, a) => s.addCredential(a[0] as unknown as Uint8Array, a[1] as unknown as Uint8Array, num(a[2]), str(a[3])),
  credential: (s, a) => s.credential(a[0] as unknown as Uint8Array),
  credentials: s => s.credentials(),
  used_credential: (s, a) => s.usedCredential(a[0] as unknown as Uint8Array, num(a[1])),
  remove_credential: (s, a) => s.removeCredential(a[0] as unknown as Uint8Array),
  start_login: (s, a) => s.startLogin(a[0] as unknown as Uint8Array),
  login: (s, a) => s.login(a[0] as string | null),
  end_login: (s, a) => s.endLogin(a[0] as string | null),
  new_setup_link: s => s.newSetupLink(),
  setup_link_valid: (s, a) => s.setupLinkValid(a[0] as string | null),
  use_setup_link: (s, a) => s.useSetupLink(str(a[0])),
  meta: (s, a) => (a.length > 1 ? s.meta(str(a[0]), a[1]) : s.meta(str(a[0]))),
  set_meta: (s, a) => s.setMeta(str(a[0]), a[1]),
  model_picks: s => s.modelPicks(),
  put_model_preset: (s, a) => s.putModelPreset(a[0]),
  remove_model_preset: (s, a) => s.removeModelPreset(a[0]),
  toggle_model_favorite: (s, a) => s.toggleModelFavorite(a[0]),
  groups: s => s.groups(),
  group: (s, a) => s.group(a[0]),
  create_group: (s, a, k) => s.createGroup(a[0] ?? k.name, a[1] ?? k.color ?? null, a.length > 2 ? a[2] : "goal" in k ? k.goal : "",
    a.length > 3 ? a[3] : k.lead_session ?? null),
  update_group: (s, a, k) => s.updateGroup(a[0], { name: a[1] ?? k.name ?? null, color: a[2] ?? k.color ?? null,
    ...("goal" in k ? { goal: k.goal } : {}), ...("lead_session" in k ? { lead_session: k.lead_session } : {}) }),
  clear_lead_session: (s, a, k) => s.clearLeadSession(a[0] as string | null, (k.keep_group_id as string | undefined) ?? null),
  delete_group: (s, a) => s.deleteGroup(a[0]),
  set_chat_group: (s, a) => s.setChatGroup(str(a[0]), a[1]),
  chat_groups: s => s.chatGroups(),
  group_chats: (s, a) => s.groupChats(str(a[0])),
  set_thread_meta: (s, a, k) => s.setThreadMeta(str(a[0]), k),
  thread_meta_map: s => s.threadMetaMap(),
  add_push: (s, a) => s.addPush(str(a[0]), a[1]),
  pushes: s => s.pushes(),
  remove_push: (s, a) => s.removePush(str(a[0])),
  deliver: (s, a) => s.deliver(str(a[0]), str(a[1])),
  inbox: (s, a) => (a.length ? s.inbox(num(a[0])) : s.inbox()),
  inbox_after: (s, a) => s.inboxAfter(...(a as number[])),
  attach_session_pr: (s, a, k) => s.attachSessionPr(str(a[0]), k as never),
  set_session_pr_state: (s, a) => s.setSessionPrState(str(a[0]), num(a[1]), str(a[2])),
  detach_session_pr: (s, a) => s.detachSessionPr(str(a[0]), str(a[1]), num(a[2])),
  session_prs: (s, a) => s.sessionPrs(a.length ? (a[0] as string | null) : null),
};
const CONNECTION_PRAGMAS = ["busy_timeout", "synchronous", "foreign_keys", "journal_mode"];

function runScenario(scenario: Scenario, path: string) {
  const world = new World();
  const open = () => new Store(path, { clock: world.clock, tokenUrlsafe: world.tokenUrlsafe, tokenHex: world.tokenHex });
  let store = open();
  const results: unknown[] = [];
  try {
    for (const step of scenario.ops) {
      if (step.op === "advance") {
        world.offset += step.seconds!;
        results.push(null);
      } else if (step.op === "reopen") {
        store.close();
        store = open();
        results.push(null);
      } else if (step.op === "pragmas") {
        results.push({ $dict: CONNECTION_PRAGMAS.map(p => [p, encode(store.db.query(`PRAGMA ${p}`).values()[0][0])]) });
      } else {
        try {
          results.push({ ok: encode(CALLS[step.op](store, step.args ?? [], kw(step.kwargs))) });
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
          results.push({ error: [error.type, error.message] });
        }
      }
    }
  } finally {
    store.close();
  }
  const mode = (p: string) => "0o" + (statSync(p).mode & 0o777).toString(8);
  return { results, modes: [mode(path), mode(join(path, ".."))], clock_calls: world.calls };
}

test("the Bun store gives the same results and leaves the same file as store.py on every case", () => {
  const root = mkdtempSync(join(tmpdir(), "nako-store-parity-"));
  try {
    const start = join(root, "start"), pyRoot = join(root, "py"), bunRoot = join(root, "bun");
    py("prepare", casesPath, start);
    cpSync(start, pyRoot, { recursive: true });
    cpSync(start, bunRoot, { recursive: true });
    const expected = py("run", casesPath, pyRoot) as Array<Record<string, unknown>>;
    let compared = 0;
    scenarios.forEach((scenario, i) => {
      const path = join(bunRoot, String(i), "portal.db");
      const actual = { ...runScenario(scenario, path), dump: (py("dump", path) as unknown[])[0] };
      expect({ scenario: scenario.name, ...actual }).toEqual({ scenario: scenario.name, ...expected[i] } as never);
      compared += scenario.ops.length;
    });
    console.log(`store parity: ${scenarios.length} scenarios, ${compared} calls, results and table dumps equal`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("opening a file Python made changes nothing in it", () => {
  const root = mkdtempSync(join(tmpdir(), "nako-store-open-"));
  try {
    const seeded = scenarios.find(s => s.seed_ops)!;
    py("prepare", casesPath, root);
    const path = join(root, String(scenarios.indexOf(seeded)), "portal.db");
    const before = py("dump", path);
    new Store(path).close();
    expect(py("dump", path)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Python and Bun writing one file at the same time lose nothing and never hit a busy error", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-store-shared-"));
  try {
    const path = join(root, "portal.db"), count = 150;
    const store = new Store(path);
    const other = Bun.spawn([python, "-I", driver, "hammer", path, "py", String(count * 2)], { stdout: "pipe", stderr: "pipe" });
    const waitUntil = Date.now() + 20_000;
    while (!store.inboxAfter(0, 1).length && Date.now() < waitUntil) await Bun.sleep(5);
    const started = Date.now() / 1000, errors: string[] = [];
    for (let i = 0; i < count; i++) {
      try {
        store.createGroup(`bun group ${i}`);
        store.deliver("bun", `message ${i}`);
        store.setThreadMeta(`bun-chat-${i % 7}`, { summary: `step ${i}` });
      } catch (error) {
        errors.push(String(error));
      }
    }
    const finished = Date.now() / 1000;
    expect(await other.exited).toBe(0);
    const theirs = JSON.parse(await new Response(other.stdout).text()) as { errors: string[]; started: number; finished: number };
    // The two writers really overlapped: Python was still writing after Bun started and before it finished.
    expect(theirs.started < finished && theirs.finished > started).toBe(true);
    expect({ bun: errors, python: theirs.errors }).toEqual({ bun: [], python: [] });
    const total = (sql: string) => store.db.query(sql).values()[0][0];
    expect(total("SELECT count(*) FROM chat_groups")).toBe(count * 3);
    expect(total("SELECT count(*) FROM inbox WHERE chat='bun'")).toBe(count);
    expect(total("SELECT count(*) FROM inbox WHERE chat='py'")).toBe(count * 2);
    expect(total("SELECT count(*) FROM chat_thread_meta")).toBe(14);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("the non-printable table matches the Python that runs the store", () => {
  expect(NON_PRINTABLE).toBe(py("printable") as string);
});
