"""Runs store parity cases through the real Python Store and prints the outcome as JSON.

python parity_driver.py prepare <cases.json> <root>  each scenario's starting file at <root>/<index>/portal.db
python parity_driver.py run <cases.json> <root>      one result per scenario, using <root>/<index>/portal.db
python parity_driver.py dump <db>...                 schema, pragmas and every row of each file
python parity_driver.py hammer <db> <who> <count>    concurrent writes for the shared-file test
python parity_driver.py printable                    the code points str.isprintable() rejects, as hex ranges

The Bun test (store.test.ts) prepares the files, runs the same cases through store.ts and compares.
"""

import json
import secrets
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dashboard"))
from portal import store as store_module
from portal.store import Store

BASE = 1764633600.25
STEP = 0.5


def decode(value):
    if isinstance(value, dict):
        if set(value) == {"$bytes"}:
            return bytes.fromhex(value["$bytes"])
        return {k: decode(v) for k, v in value.items()}
    if isinstance(value, list):
        return [decode(v) for v in value]
    return value


def encode(value):
    if isinstance(value, bytes):
        return {"$bytes": value.hex()}
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int):
        return {"$int": str(value)}
    if isinstance(value, float):
        return {"$float": repr(value)}
    if isinstance(value, dict):
        return {"$dict": [[k, encode(v)] for k, v in value.items()]}
    if isinstance(value, list):
        return [encode(v) for v in value]
    raise TypeError(f"can't encode {type(value).__name__}")


class World:
    """The injected clock and token makers, advancing the same way on both sides."""

    def __init__(self):
        self.calls = 0
        self.offset = 0.0
        self.urlsafe = 0
        self.hex = 0

    def clock(self):
        now = BASE + self.offset + STEP * self.calls
        self.calls += 1
        return now

    def token_urlsafe(self, nbytes):
        self.urlsafe += 1
        return f"tok{nbytes}-{self.urlsafe}"

    def token_hex(self, nbytes):
        self.hex += 1
        return f"{self.hex:0{nbytes * 2}x}"


def dump(path):
    """Every table's rows as SQL literals, plus the schema and the file-level pragmas."""
    db = sqlite3.connect(path)
    try:
        master = [list(r) for r in db.execute("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid")]
        tables = {}
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
            cols = [r[1] for r in db.execute(f'PRAGMA table_info("{name}")')]
            select = ", ".join(f'quote("{c}")' for c in cols)
            tables[name] = [list(r) for r in db.execute(f'SELECT {select} FROM "{name}" ORDER BY rowid')]
        pragmas = {p: db.execute(f"PRAGMA {p}").fetchone()[0] for p in FILE_PRAGMAS}
    finally:
        db.close()
    return {"master": master, "tables": tables, "pragmas": pragmas}


FILE_PRAGMAS = ("journal_mode", "page_size", "auto_vacuum", "encoding", "user_version", "application_id", "schema_version")
CONNECTION_PRAGMAS = ("busy_timeout", "synchronous", "foreign_keys", "journal_mode")


def run_scenario(scenario, path):
    world = World()
    store_module.secrets.token_urlsafe = world.token_urlsafe
    store_module.secrets.token_hex = world.token_hex
    store = None
    results = []

    def open_store():
        return Store(path, clock=world.clock)

    try:
        store = open_store()
        for step in scenario["ops"]:
            op = step["op"]
            if op == "advance":
                world.offset += step["seconds"]
                results.append(None)
                continue
            if op == "reopen":
                store.db.close()
                store = open_store()
                results.append(None)
                continue
            if op == "pragmas":
                results.append(encode({p: store.db.execute(f"PRAGMA {p}").fetchone()[0] for p in CONNECTION_PRAGMAS}))
                continue
            try:
                value = getattr(store, op)(*decode(step.get("args", [])), **decode(step.get("kwargs", {})))
                results.append({"ok": encode(value)})
            except Exception as error:  # noqa: BLE001 - the error class and message are what's compared
                results.append({"error": [type(error).__name__, str(error)]})
    finally:
        if store is not None:
            store.db.close()
        store_module.secrets.token_urlsafe = secrets.token_urlsafe
        store_module.secrets.token_hex = secrets.token_hex
    mode = Path(path).stat().st_mode & 0o777, Path(path).parent.stat().st_mode & 0o777
    return {"results": results, "dump": dump(path), "modes": [oct(m) for m in mode], "clock_calls": world.calls}


def prepare(scenario, path):
    """A starting file: raw SQL (an older schema), ops through the Python Store, or nothing."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if "seed_sql" in scenario:
        db = sqlite3.connect(path)
        db.executescript(scenario["seed_sql"])
        db.close()
    if "seed_ops" in scenario:
        run_scenario({"ops": scenario["seed_ops"]}, path)


def ranges(codes):
    out, start, last = [], None, None
    for c in codes:
        if start is None:
            start = last = c
        elif c == last + 1:
            last = c
        else:
            out.append((start, last))
            start = last = c
    out.append((start, last))
    return " ".join(f"{a:x}" if a == b else f"{a:x}-{b:x}" for a, b in out)


def hammer(path, who, count):
    """Writes through the same paths as the Bun side, then reports any error instead of raising."""
    store = Store(path)
    errors = []
    started = time.time()
    for i in range(count):
        try:
            store.create_group(f"{who} group {i}")
            store.deliver(f"{who}", f"message {i}")
            store.set_thread_meta(f"{who}-chat-{i % 7}", summary=f"step {i}")
        except Exception as error:  # noqa: BLE001
            errors.append(f"{type(error).__name__}: {error}")
    store.db.close()
    return {"errors": errors, "started": started, "finished": time.time()}


def main():
    command = sys.argv[1]
    if command == "prepare":
        cases = json.loads(Path(sys.argv[2]).read_text())
        for i, s in enumerate(cases["scenarios"]):
            prepare(s, Path(sys.argv[3]) / str(i) / "portal.db")
        out = None
    elif command == "dump":
        out = [dump(p) for p in sys.argv[2:]]
    elif command == "run":
        cases = json.loads(Path(sys.argv[2]).read_text())
        root = Path(sys.argv[3])
        out = [run_scenario(s, root / str(i) / "portal.db") for i, s in enumerate(cases["scenarios"])]
    elif command == "hammer":
        out = hammer(sys.argv[2], sys.argv[3], int(sys.argv[4]))
    elif command == "printable":
        out = ranges([c for c in range(sys.maxunicode + 1) if not chr(c).isprintable()])
    else:
        raise SystemExit(f"unknown command {command}")
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    main()
