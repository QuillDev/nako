"""Runs overview parity cases through the real group_overview.py and offline.py and prints one JSON line per case.

    portal/.venv/bin/python -I driver.py setup <cases.json>       build the file fixtures
    portal/.venv/bin/python -I driver.py run <cases.json>         print each case's result
    portal/.venv/bin/python -I driver.py hold <db> <kind>         hold a database open for a scenario (see hold())

The Bun side (parity.test.ts) runs the same cases file through the port and compares each line as text.
Results: tuples are lists, sets sorted lists, bytes {"bytes": hex}, paths str. Errors: a ValueError
keeps its message (a library's ValueError only its kind), an sqlite3 error its class and message,
TypeError, AttributeError, KeyError, IndexError, RuntimeError and OverflowError are all "crash".
"""

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "dashboard"))

from portal import group_overview as go  # noqa: E402
from portal import offline as off  # noqa: E402


def with_home(fn):
    def run(*args, home):
        os.environ["HOME"] = home
        return fn(*args)

    return run


FUNCTIONS = {
    "preview_hosts_for": go.preview_hosts_for,
    "pull_requests": go.pull_requests,
    "preview_links": go.preview_links,
    "tool_places": go.tool_places,
    "checkout_branch": with_home(go.checkout_branch),
    "clean_snippet": go.clean_snippet,
    "classify_thread": go.classify_thread,
    "is_background_thread": go.is_background_thread,
    "tail_info": go._tail_info,
    "sort_threads": go.sort_threads,
    "summarize_counts": go.summarize_counts,
    "with_results": off.with_results,
    "original_user_messages": off.original_user_messages,
    "homes": off._homes,
    "raw_thread": off.raw_thread,
    "context": off._context,
    "lineage": off._lineage,
}


class World:
    """One scenario's injected clock, its home, and the objects its steps act on."""

    def __init__(self):
        self.now = 0.0
        self.clock_calls = 0
        self.home = None
        self.inspector = None
        self.offline = None
        self.holders = []

    def clock(self):
        self.clock_calls += 1
        return self.now


def step(world, case):
    fn, args, kw = case["fn"], case.get("args", []), dict(case.get("kwargs") or {})
    if fn == "now":
        world.now = args[0]
        return None
    if fn == "home":
        world.home = args[0]
        return None
    if fn == "sql":
        with sqlite3.connect(args[0]) as db:
            db.executescript(args[1])
        db.close()
        return None
    if fn == "hold":
        holder = subprocess.Popen([sys.executable, "-I", __file__, "hold", *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        assert holder.stdout.readline().strip() == b"ready"
        world.holders.append(holder)
        return None
    if fn == "release":
        for holder in world.holders:
            holder.stdin.close()
            holder.wait()
        world.holders.clear()
        return None
    if fn == "clock_calls":
        return world.clock_calls
    if fn == "Inspector":
        home = (lambda: world.home) if kw.pop("callable", False) else kw.pop("home")
        world.inspector = go.GroupInspector(home, clock=world.clock, **kw)
        return None
    if fn == "Inspector.inspect_chats":
        chats = set(args[0])
        for key in ("request_sessions",):
            if kw.get(key) is not None:
                kw[key] = set(kw[key])
        return world.inspector.inspect_chats(chats, **kw)
    if fn == "Inspector.available":
        return world.inspector.available
    if fn == "Inspector.state":
        return str(world.inspector.state)
    if fn == "Inspector.reset":
        return world.inspector.reset()
    if fn == "Offline":
        home = (lambda: world.home) if kw.pop("callable", False) else kw.pop("home")
        # The real install's settings: the child projection runs first (with this Python) and falls back.
        world.offline = off.Offline(home, agent="nako")
        return None
    if fn == "Offline.home":
        return str(world.offline.home)
    if fn.startswith("Offline."):
        return getattr(world.offline, fn.split(".", 1)[1])(*args, **kw)
    if "home" in case:
        kw["home"] = case["home"]
    return FUNCTIONS[fn](*args, **kw)


def norm(value):
    if isinstance(value, dict):
        return {k: norm(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [norm(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted(norm(v) for v in value)
    if isinstance(value, bytes):
        return {"bytes": value.hex()}
    if isinstance(value, Path):
        return str(value)
    return value


def call(world, case):
    started = time.monotonic()
    try:
        out = {"ok": norm(step(world, case))}
    except sqlite3.Error as error:
        out = {"error": type(error).__name__, "message": str(error)}
    except ValueError as error:
        out = {"error": "ValueError", "message": str(error)} if type(error) is ValueError else {"error": "ValueError", "library": True}
    except (TypeError, AttributeError, KeyError, IndexError, RuntimeError, OverflowError):
        out = {"error": "crash"}
    if case.get("timed"):
        out["seconds"] = int(time.monotonic() - started)
    return out


def build(fixture):
    """One scenario's files: dirs, files (text or hex), symlinks and SQLite databases."""
    for entry in fixture:
        path = Path(entry["path"])
        path.parent.mkdir(parents=True, exist_ok=True)
        kind = entry["kind"]
        if kind == "dir":
            path.mkdir(exist_ok=True)
        elif kind == "file":
            path.write_bytes(bytes.fromhex(entry["hex"]) if "hex" in entry else entry.get("text", "").encode())
        elif kind == "symlink":
            path.symlink_to(entry["target"])
        elif kind == "sqlite":
            with sqlite3.connect(path) as db:
                db.executescript(entry["sql"])
            db.close()
        if "mode" in entry:
            path.chmod(entry["mode"])


def hold(path, kind):
    """Keep a database busy until stdin closes. `wal`: commit rows into the WAL (never checkpointed while
    open) and leave a further write uncommitted. `lock`: take an exclusive lock on a rollback-journal file."""
    db = sqlite3.connect(path, isolation_level=None)
    if kind == "wal":
        db.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-wal', 'assistant', 'committed while held', 50)")
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-wal', 'assistant', 'never committed?', 60)")
    else:
        db.execute("BEGIN EXCLUSIVE")
    sys.stdout.write("ready\n")
    sys.stdout.flush()
    sys.stdin.read()
    db.execute("ROLLBACK")
    db.close()


def main():
    os.umask(0o022)
    if sys.argv[1] == "hold":
        hold(sys.argv[2], sys.argv[3])
        return
    mode, cases_path = sys.argv[1], sys.argv[2]
    cases = json.loads(Path(cases_path).read_text(encoding="utf-8"))
    out = sys.stdout
    for case in cases:
        if "scenario" in case:
            scenario = case["scenario"]
            if mode == "setup":
                shutil.rmtree(scenario["root"], ignore_errors=True)
                Path(scenario["root"]).mkdir(parents=True)
                build(scenario["fixture"])
                continue
            world = World()
            cwd = os.getcwd()
            os.chdir(scenario["root"])
            try:
                steps = [call(world, s) for s in scenario["steps"]]
            finally:
                step(world, {"fn": "release"})
                os.chdir(cwd)
            out.write(json.dumps({"steps": steps}) + "\n")
        elif mode == "run":
            out.write(json.dumps(call(World(), case)) + "\n")


if __name__ == "__main__":
    main()
