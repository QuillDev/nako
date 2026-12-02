/**
 * Parity: every shared case runs through the real Python prs.py (parity/driver.py) and through this port,
 * and the two results must match, errors included. From portal/server, re-record with
 * PARITY_RECORD=1 bun test prs/prs.test.ts. Live mode uses portal/.venv (scripts/setup.sh) or
 * PRS_PARITY_PYTHON (Python 3.14). PARITY_NO_PYTHON=1 forces replay.
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Dict, PyDict, PyError, iter, jsonDumps, jsonLoads, sorted } from "./py.ts";
import * as logic from "./logic.ts";
import * as io from "./io.ts";
import { type Case, CASES, NOW } from "./parity/cases.ts";
import { buildFixtures } from "./parity/fixtures.ts";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "../../..");
const PYTHON = process.env.PRS_PARITY_PYTHON ?? join(REPO, "portal/.venv/bin/python");
process.env.TZ = "America/Los_Angeles";

const live = process.env.PARITY_NO_PYTHON !== "1" && existsSync(join(REPO, "portal/dashboard/portal/prs.py"));
const record = process.env.PARITY_RECORD === "1";
const expectedPath = join(HERE, "expected.json");
const cacheSeedsPath = join(HERE, "parity/cache-seeds.json");
let work: string;
let deps: io.GhDeps;

const CONSTS: Dict = {
  VIEWER_QUERY: io.VIEWER_QUERY,
  NODES_QUERY: io.NODES_QUERY,
  SEARCH_QUERY: io.SEARCH_QUERY,
  MERGED_QUERY: io.MERGED_QUERY,
  COMBINED_INDEX_QUERY: io.COMBINED_INDEX_QUERY,
};
function sub(v: unknown): unknown {
  if (typeof v === "string" && v.startsWith("$")) return v.startsWith("$PATH:") ? join(work, v.slice(6)) : CONSTS[v.slice(1)];
  if (Array.isArray(v)) return v.map(sub);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x)]));
  return v;
}
const pyDict = <V>(o: unknown, map: (v: unknown) => V = v => v as V) => {
  const d = new PyDict<V>();
  for (const [k, v] of Object.entries(o as Dict)) d.set(k, map(v));
  return d;
};
const ghCalls = () => {
  const log = join(work, "gh.log");
  if (!existsSync(log)) return [];
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  unlinkSync(log);
  return sorted(lines);
};

class Store implements io.PRStore {
  links: Dict[];
  constructor(links: unknown, readonly groups: unknown) {
    this.links = iter(links ?? []).map(l => ({ ...(l as Dict) }));
  }
  session_prs(session?: string) {
    return sorted(this.links.filter(r => session === undefined || r.session === session).map(r => ({ ...r })), r => r.linked_at, true);
  }
  set_session_pr_state(repo: unknown, number: unknown, state: unknown) {
    for (const r of this.links) if (r.repo === repo && r.number === number) r.state = state;
  }
  chat_groups() {
    return this.groups;
  }
}

class StopRun extends Error {}
const turn = () => new Promise<void>(r => setTimeout(r, 0));

async function runService(c: Dict, index: number) {
  const clock = [(c.clock as number) ?? 1000.0];
  const store = new Store(c.links, c.groups ?? {});
  const script = c.collector as unknown[];
  const seen = { calls: [] as unknown[][], asked: [] as unknown[], updates: 0 };
  const lookupStates = (c.lookup ?? {}) as Dict;
  let ticks = 0;
  let stopAt = Infinity;
  const make = () =>
    new io.PRService(store, c.home ? (sub(c.home) as string) : null, {
      viewer: (c.viewer as string) ?? null,
      cachePath: c.cache ? join(work, `svc-${index}-bun.gz`) : null,
      ...(c.ttl === undefined ? {} : { ttl: c.ttl as number }),
      readonly: (c.readonly as boolean) ?? false,
      collector: viewer => {
        const reply = script[Math.min(seen.calls.length, script.length - 1)] as Dict;
        seen.calls.push([viewer, clock[0]]);
        if (reply && typeof reply === "object" && "$raise" in reply) throw new logic.PRError(reply.$raise as string);
        return reply;
      },
      linkLookup: refs => {
        seen.asked.push(...refs.map(r => [...r]));
        return Object.fromEntries(refs.map(([r, n]) => `${r}#${n}`).filter(k => k in lookupStates).map(k => [k, lookupStates[k]]));
      },
      onUpdate: () => void seen.updates++,
      clock: () => clock[0]!,
      now: () => NOW,
      sleep: async s => {
        clock[0]! += s;
        if (++ticks >= stopAt) throw new StopRun();
        await turn();
      },
      warn: () => {},
    });
  let svc = make();
  const out: unknown[] = [];
  for (const step of c.steps as Dict[]) {
    if (step.op === "advance") clock[0]! += step.s as number;
    else if (step.op === "restart") svc = make();
    else if (step.op === "idle") {
      await svc.idle();
      await turn();
    } else if (step.op === "run") {
      const watched = step.watched as boolean[];
      stopAt = step.ticks as number;
      await svc.run(() => watched[Math.min(ticks, watched.length - 1)]!).catch(e => {
        if (!(e instanceof StopRun)) throw e;
      });
      out.push({ op: "run", calls: seen.calls });
    } else {
      const opts = { refresh: (step.refresh as boolean) ?? false, passive: (step.passive as boolean) ?? false };
      const value = step.op === "snapshot" ? await svc.snapshot(opts) : await svc.forSession(step.session as string, opts);
      out.push({ op: step.op, value, calls: seen.calls.length, asked: seen.asked, links: store.session_prs(), updates: seen.updates });
    }
  }
  return out;
}

async function runCase(c: Case, index: number): Promise<unknown> {
  const a = sub(c.args ?? []) as unknown[];
  const warn = () => {};
  switch (c.fn) {
    case "service": return runService(c as Dict, index);
    case "cache": {
      io.saveDiskCache(join(work, `cache-${index}-bun.gz`), a[0], a[1], a[2] ? io.posixPath(a[2] as string) : null, warn);
      return [io.loadDiskCache(join(work, `cache-${index}-py.gz`), warn), io.loadDiskCache(join(work, `cache-${index}-bun.gz`), warn)];
    }
    case "load_disk_cache": return io.loadDiskCache(a[0] as string | null, warn);
    case "load_seed_snapshot": return io.loadSeedSnapshot(a[0] as string | null, warn);
    case "infer_pr_owners": return io.inferPrOwners(a[0] as unknown[], a[1] as string);
    case "session_meta": return io.sessionMeta(a[0] as string | null);
    case "assemble_view": return logic.assembleView(a[0], { ...(a[1] as Dict), now: () => NOW });
    case "graphql": return io.graphql(deps, a[0] as string, a[1] as io.Vars);
    case "collect_live": return io.collectLive(deps, a[0], { previous: a[1], allowConditional: a[2] as boolean });
    case "build_stacks": {
      const [groups, rel] = logic.buildStacks(a[0] as unknown[], a[1] as unknown[]);
      return [groups, logic.relationsObject(rel)];
    }
    case "gh_json": return io.ghJson(deps, a[0] as string[]);
    case "gh_rest_conditional": return io.ghRestConditional(deps, a[0] as string, a[1]);
    case "search_prs": return io.searchPrs(deps, a[0] as string, a[1], a[2] as number);
    case "hydrate_nodes": return io.hydrateNodes(deps, a[0] as Dict[], a[1] as number);
    case "merged_prs": return io.mergedPrs(deps, a[0]);
    case "check_activity_etags": return io.checkActivityEtags(deps, a[0], a[1]);
    case "lookup_pr_states": return io.lookupPrStates(deps, a[0] as unknown[]);
    case "check_read_only": return logic.checkReadOnly(a[0] as unknown[]);
    case "parse_pr_ref": return logic.parsePrRef(a[0]);
    case "validated_ref": return logic.validatedRef(a[0] as string, a[1], a[2] as string);
    case "is_bot": return logic.isBot(a[0]);
    case "is_pullfrog": return logic.isPullfrog(a[0]);
    case "check_bucket": return logic.checkBucket(a[0]);
    case "normalize_pr": return logic.normalizePr(a[0], a[1]);
    case "parse_iso_ts": return logic.parseIsoTs(a[0]);
    case "is_rate_limit_error": return logic.isRateLimitError(a[0]);
    case "merge_rate_limit": return logic.mergeRateLimit(a[0], a[1]);
    case "index_entry": return logic.indexEntry(a[0], a[1]);
    case "needs_rehydrate": return logic.needsRehydrate(a[0], a[1], a[2] as number);
    case "merged_parent_candidates": return logic.mergedParentCandidates(a[0] as unknown[], a[1] as unknown[]);
    case "withholds": return logic.withholds(a[0]);
    case "ci_summary": return logic.ciSummary(a[0]);
    case "review_summary": return logic.reviewSummary(a[0], a[1], a[2]);
    case "evaluate_pr": return logic.evaluatePr(a[0], a[1], a[2], a[3]);
    case "quick_actions": return logic.quickActionsFor(a[0], logic.evaluatePr(a[0], a[1], a[2], a[3]), a[1]);
    case "rank_inferred_owner":
      return logic.rankInferredOwner(
        pyDict(a[0], v => ({ ...(v as logic.ChatEntry) })),
        pyDict(a[1], v => v as unknown[]),
        pyDict(a[2], v => v as unknown[]),
      );
    case "attach_group_lead": return logic.attachGroupLead(a[0], pyDict(a[1], v => v as unknown[]), a[2]);
  }
  throw new Error(`no Bun runner for ${c.fn}`);
}

/** Both sides compared as parsed JSON with key order kept; see parity/README.md for the one normalization. */
function same(a: unknown, b: unknown, path = "$"): string | null {
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b) || (a === b) ? null : `${path}: ${a} != ${b}`;
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b) || (a === null) !== (b === null)) return `${path}: ${jsonDumps(a)} != ${jsonDumps(b)}`;
  if (Array.isArray(a)) {
    if (a.length !== (b as unknown[]).length) return `${path}: length ${a.length} != ${(b as unknown[]).length}`;
    for (let i = 0; i < a.length; i++) {
      const d = same(a[i], (b as unknown[])[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a && typeof a === "object") {
    const ka = Object.keys(a), kb = Object.keys(b as object);
    if (ka.join("\u0000") !== kb.join("\u0000")) return `${path}: keys ${jsonDumps(ka)} != ${jsonDumps(kb)}`;
    for (const k of ka) {
      const d = same((a as Dict)[k], (b as Dict)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : `${path}: ${jsonDumps(a)} != ${jsonDumps(b)}`;
}

test("the Bun PR tracker matches prs.py on every shared case", async () => {
  if (record && !live) throw new Error("re-record requires prs.py");
  work = mkdtempSync(join(tmpdir(), "nako-prs-parity-"));
  try {
    const fakeGh = join(work, "gh");
    const command = live ? [PYTHON, "-I", join(HERE, "parity/fake_gh.py")] : [process.execPath, join(HERE, "parity/fake-gh.ts")];
    const shellQuote = (arg: string) => "'" + arg.replaceAll("'", "'\"'\"'") + "'";
    writeFileSync(fakeGh,
      `#!/bin/sh\nFAKE_GH_RULES=${shellQuote(join(work, "gh-rules.json"))} FAKE_GH_LOG=${shellQuote(join(work, "gh.log"))} exec ${command.map(shellQuote).join(" ")} "$@"\n`);
    chmodSync(fakeGh, 0o755);
    deps = { gh: fakeGh, now: () => NOW };
    buildFixtures(work);
    const spec = JSON.stringify({ now: NOW, cases: CASES });
    const cases = (jsonLoads(spec) as { cases: Case[] }).cases;
    const cacheCases = cases.flatMap((c, i) => c.fn === "cache" ? [i] : []);
    const cacheSeed = (i: number) => join(work, `cache-${i}-py.gz`);
    const recorded = record ? undefined : readFileSync(expectedPath, "utf8");
    const recordedSeeds = record ? undefined : readFileSync(cacheSeedsPath, "utf8");
    const relativePaths = (text: string) => text.replaceAll(`${work}/`, "");
    let liveText: string | undefined, seedText: string | undefined;
    if (live) {
      const casesPath = join(work, "cases.json");
      writeFileSync(casesPath, spec);
      // Bun's cache files must exist before Python tries to read them.
      for (const i of cacheCases) {
        const a = sub(cases[i]!.args) as unknown[];
        io.saveDiskCache(join(work, `cache-${i}-bun.gz`), a[0], a[1], a[2] ? io.posixPath(a[2] as string) : null, () => {});
      }
      const py = Bun.spawnSync([PYTHON, "-I", join(HERE, "parity/driver.py"), casesPath, work, fakeGh], { env: { ...process.env } });
      expect(new TextDecoder().decode(py.stderr)).toBe("");
      expect(py.exitCode).toBe(0);
      liveText = relativePaths(new TextDecoder().decode(py.stdout));
      seedText = JSON.stringify(cacheCases.map(i => {
        const gzip = readFileSync(cacheSeed(i));
        // The gzip header contains wall-clock time; keep the rest of the Python-written file intact.
        gzip.writeUInt32LE(0, 4);
        return gzip.toString("base64");
      })) + "\n";
    } else {
      const seeds = JSON.parse(recordedSeeds!) as string[];
      expect(seeds.length).toBe(cacheCases.length);
      cacheCases.forEach((i, j) => writeFileSync(cacheSeed(i), Buffer.from(seeds[j]!, "base64")));
    }
    const expected = (liveText ?? recorded!).split("\n").filter(Boolean);
    expect(expected.length).toBe(cases.length);

    const diffs: string[] = [];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      if (c.gh) writeFileSync(join(work, "gh-rules.json"), JSON.stringify(c.gh));
      let result: Dict;
      try {
        result = { ok: await runCase(c, i) };
      } catch (error) {
        result = { error: error instanceof PyError ? [error.type, error.message] : ["JS", String((error as Error)?.stack ?? error)] };
      }
      if (c.gh) result.gh_calls = ghCalls();
      const d = same(jsonLoads(expected[i]!), jsonLoads(relativePaths(jsonDumps(result))));
      if (d) diffs.push(`#${i} ${c.name}: ${d}`);
    }
    console.log(`prs parity: ${cases.length} cases compared, ${cases.length - diffs.length} equal`);
    expect(diffs).toEqual([]);
    if (record) {
      writeFileSync(expectedPath, liveText!);
      writeFileSync(cacheSeedsPath, seedText!);
    } else if (liveText !== undefined && (liveText !== recorded || seedText !== recordedSeeds)) {
      throw new Error("PR tracker fixture is stale; re-record with PARITY_RECORD=1 bun test prs/prs.test.ts");
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 300_000);
