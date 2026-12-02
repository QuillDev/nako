"""Runs the shared parity cases through the real portal/dashboard/portal/prs.py and prints one JSON line
per case. prs.test.ts runs the same cases through the Bun port and compares line by line.

usage: python -I driver.py <cases.json> <workdir> <fake-gh>
"""

from __future__ import annotations

import asyncio
import json
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "portal" / "dashboard"))

from portal import prs  # noqa: E402

CASES, WORK, FAKE_GH = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
spec = json.loads(CASES.read_text(encoding="utf-8"))
NOW = spec["now"]


class FixedTime:
    """prs.time with a fixed wall clock (time.time) so snapshots carry the same taken_at on both sides."""

    def __getattr__(self, name):
        import time

        return getattr(time, name)

    @staticmethod
    def time():
        return NOW


class FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime.fromtimestamp(NOW, tz)


async def _inline_to_thread(fn, /, *args, **kwargs):
    """asyncio.to_thread run inline: step outcomes then don't depend on worker-thread timing."""
    return fn(*args, **kwargs)


asyncio.to_thread = _inline_to_thread
prs.time = FixedTime()
prs.datetime = FixedDatetime
prs.GH = FAKE_GH
prs.log.disabled = True


def sub(value):
    """Swap "$NAME" placeholders for module query constants and fixture paths."""
    if isinstance(value, str) and value.startswith("$"):
        name = value[1:]
        if name.startswith("PATH:"):
            return str(WORK / name[5:])
        return getattr(prs, name)
    if isinstance(value, list):
        return [sub(v) for v in value]
    if isinstance(value, dict):
        return {k: sub(v) for k, v in value.items()}
    return value


def gh_calls():
    log = WORK / "gh.log"
    if not log.exists():
        return []
    lines = log.read_text(encoding="utf-8").splitlines()
    log.unlink()
    return sorted(lines)


def set_rules(rules):
    (WORK / "gh-rules.json").write_text(json.dumps(rules or []), encoding="utf-8")


class Store:
    """The store interface PRService calls; the store port owns the real SQL."""

    def __init__(self, links, groups):
        self.links = [dict(link) for link in links]
        self.groups = groups

    def session_prs(self, session=None):
        rows = [dict(r) for r in self.links if session is None or r["session"] == session]
        return sorted(rows, key=lambda r: r["linked_at"], reverse=True)

    def set_session_pr_state(self, repo, number, state):
        for r in self.links:
            if r["repo"] == repo and r["number"] == number:
                r["state"] = state

    def chat_groups(self):
        return self.groups


class StopRun(Exception):
    pass


async def run_loop(svc, step, clock):
    """Run PRService.run with a sleep that advances the injected clock and stops after step["ticks"] sleeps."""
    ticks = [0]
    watched = step["watched"]
    real = asyncio

    class Loop:
        def __getattr__(self, name):
            return getattr(real, name)

        @staticmethod
        async def sleep(seconds):
            clock[0] += seconds
            ticks[0] += 1
            if ticks[0] >= step["ticks"]:
                raise StopRun
            await real.sleep(0)

    prs.asyncio = Loop()
    try:
        await svc.run(lambda: watched[min(ticks[0], len(watched) - 1)])
    except StopRun:
        pass
    finally:
        prs.asyncio = real


async def run_service(case, index):
    clock = [case.get("clock", 1000.0)]
    store = Store(case.get("links", []), case.get("groups", {}))
    script = case["collector"]
    seen = {"calls": [], "asked": [], "updates": 0}

    def collector(viewer=None):
        n = len(seen["calls"])
        seen["calls"].append([viewer, clock[0]])
        reply = script[min(n, len(script) - 1)]
        if isinstance(reply, dict) and "$raise" in reply:
            raise prs.PRError(reply["$raise"])
        return reply

    lookup_states = case.get("lookup", {})

    def lookup(refs):
        seen["asked"].extend([list(r) for r in refs])
        return {f"{r}#{n}": lookup_states[f"{r}#{n}"] for r, n in refs if f"{r}#{n}" in lookup_states}

    def on_update():
        seen["updates"] += 1

    home = sub(case["home"]) if case.get("home") else None
    cache = str(WORK / f"svc-{index}-py.gz") if case.get("cache") else None

    def make():
        return prs.PRService(
            store,
            home=home,
            viewer=case.get("viewer"),
            cache_path=cache,
            **({"ttl": case["ttl"]} if "ttl" in case else {}),
            readonly=case.get("readonly", False),
            collector=collector,
            link_lookup=lookup,
            on_update=on_update,
            clock=lambda: clock[0],
        )

    svc = make()
    out = []
    for step in case["steps"]:
        op = step["op"]
        if op == "advance":
            clock[0] += step["s"]
            continue
        if op == "restart":
            svc = make()
            continue
        if op == "idle":
            while svc._running is not None and not svc._running.done():
                try:
                    await asyncio.shield(svc._running)
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.sleep(0)
            continue
        if op == "run":
            await run_loop(svc, step, clock)
            out.append({"op": "run", "calls": seen["calls"]})
            continue
        if op == "snapshot":
            value = await svc.snapshot(refresh=step.get("refresh", False), passive=step.get("passive", False))
        else:
            value = await svc.for_session(step["session"], refresh=step.get("refresh", False), passive=step.get("passive", False))
        out.append({"op": op, "value": value, "calls": len(seen["calls"]), "asked": seen["asked"], "links": store.session_prs(), "updates": seen["updates"]})
    return out


def run_case(case, index):
    fn = case["fn"]
    args = sub(case.get("args", []))
    if "gh" in case:
        set_rules(case["gh"])
    if fn == "service":
        return asyncio.run(run_service(case, index))
    if fn == "cache":
        py_path = WORK / f"cache-{index}-py.gz"
        prs._save_disk_cache(py_path, args[0], args[1], Path(args[2]) if args[2] else None)
        return [prs._load_disk_cache(py_path), prs._load_disk_cache(WORK / f"cache-{index}-bun.gz")]
    if fn == "load_disk_cache":
        return prs._load_disk_cache(Path(args[0]) if args[0] else None)
    if fn == "load_seed_snapshot":
        return prs._load_seed_snapshot(Path(args[0]) if args[0] else None)
    if fn == "infer_pr_owners":
        return prs.infer_pr_owners(args[0], Path(args[1]))
    if fn == "session_meta":
        return prs._session_meta(Path(args[0]) if args[0] else None)
    if fn == "assemble_view":
        return prs.assemble_view(args[0], **args[1])
    if fn == "graphql":
        return prs.graphql(args[0], **dict(args[1]))
    if fn == "collect_live":
        return prs.collect_live(args[0], previous=args[1], allow_conditional=args[2])
    if fn == "build_stacks":
        groups, rel = prs.build_stacks(*args)
        return [groups, rel]
    if fn == "gh_json":
        return prs.gh_json(*args[0])
    if fn == "quick_actions":
        ev = prs.evaluate_pr(*args)
        return prs.quick_actions_for(args[0], ev, args[1])
    if fn == "hydrate_nodes":
        return prs._hydrate_nodes(*args[:1], **({"batch_size": args[1]} if len(args) > 1 else {}))
    if fn == "check_read_only":
        return prs.check_read_only(args[0])
    name = {
        "parse_iso_ts": "_parse_iso_ts",
        "is_rate_limit_error": "_is_rate_limit_error",
        "merge_rate_limit": "_merge_rate_limit",
        "index_entry": "_index_entry",
        "merged_parent_candidates": "_merged_parent_candidates",
        "rank_inferred_owner": "_rank_inferred_owner",
        "attach_group_lead": "_attach_group_lead",
        "withholds": "_withholds",
        "validated_ref": "_validated_ref",
        "search_prs": "_search_prs",
        "hydrate_nodes": "_hydrate_nodes",
        "merged_prs": "_merged_prs",
        "check_activity_etags": "_check_activity_etags",
    }.get(fn, fn)
    if fn == "needs_rehydrate":
        return prs._needs_rehydrate(args[0], args[1], now=args[2])
    return getattr(prs, name)(*args)


(WORK / "gh.log").unlink(missing_ok=True)
for i, case in enumerate(spec["cases"]):
    try:
        result = {"ok": run_case(case, i)}
    except Exception as error:  # noqa: BLE001
        result = {"error": [type(error).__name__, str(error)]}
    if "gh" in case:
        result["gh_calls"] = gh_calls()
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
