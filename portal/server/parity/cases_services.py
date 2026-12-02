"""This machine's services (routes/services.ts): the environments command and the release update job.

Both servers run the same fakes: an environments command and stop command in a shared temp dir,
and per side a `bash` link plus a fake `systemctl` on PATH and an installed release under
$XDG_DATA_HOME/nako whose install script prints whatever version the test sets. Nothing real runs.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3

from harness import Harness, compare_http

ELSEWHERE = "https://elsewhere.example.test"


def script(path, body):
    path.write_text("#!/bin/bash\n" + body)
    path.chmod(0o755)


def listing(*envs, **extra):
    return json.dumps({"title": "Stacks", "environments": list(envs), **extra})


async def guarded(h: Harness, method, path, **options):
    await h.same(f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False), **options)
    await h.same(f"401 {method} {path} unknown login", method, path, headers=h.headers(cookie=False, extra={"Cookie": "__Host-portal=nope"}), **options)
    if method == "POST":
        await h.same(f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)
        await h.same(f"403 {method} {path} no origin", method, path, headers=h.headers(origin=None), **options)
    else:
        await h.same(f"HEAD {path}", "HEAD", path, headers=h.headers(origin=None))


async def environments(h: Harness):
    fakes = h.a.root.parent / "fakes"
    fakes.mkdir(exist_ok=True)
    out = fakes / "envs.out"
    # The listing comes from envs.out; "exit N" in envs.fail makes it fail with that code and stderr.
    script(fakes / "envs.sh", f'f="{fakes}/envs.fail"; if [[ -s $f ]]; then read -r code msg < "$f"; [[ -n $msg ]] && echo "$msg" >&2; exit "$code"; fi; printf "%s" "$(<{out})"\n')
    script(fakes / "envs-stop.sh", 'if [[ $1 == gamma ]]; then echo "first line" >&2; echo "gamma would not stop" >&2; exit 3; fi; exit 0\n')
    path = "/api/environments"
    out.write_text(listing(
        {"name": "alpha", "status": "running", "memory": 1024, "detail": "  two   words ", "session": "chat-1", "links": [{"label": "app", "url": "https://alpha.example.test"}, {"url": "ftp://x.example.test"}]},
        {"name": "beta", "status": "stopped"},
        {"name": "gamma", "status": "partial"},
        {"name": "delta", "status": "odd", "memory": -1},
        {"status": "running"},
        links=[{"url": "https://signin.example.test/x"}],
    ))
    await h.same(f"GET {path}", "GET", path, headers=h.headers(origin=None))
    await guarded(h, "GET", path)
    stop = "/api/environments/{}/stop"
    await guarded(h, "POST", stop.format("alpha"))
    await h.same("404 stop a stopped environment", "POST", stop.format("beta"), headers=h.headers())
    await h.same("404 stop an unknown environment", "POST", stop.format("nope"), headers=h.headers())
    await h.same("404 stop an escaped name", "POST", stop.format("al%70ha%20x"), headers=h.headers())
    await h.same("502 stop command fails", "POST", stop.format("gamma"), headers=h.headers())
    await h.same("POST stop a running environment", "POST", stop.format("alpha"), headers=h.headers())
    # Each stop drops the cached listing, and failures aren't cached, so every case below runs the command.
    fails = {
        "not JSON": ("", "{nope"),
        "no environments list": ("", json.dumps({"environments": {}})),
        "a list at the top": ("", "[]"),
        "exit 1 with stderr": ("1 it broke", ""),
        "exit 2 without stderr": ("2", ""),
    }
    for label, (fail, text) in fails.items():
        (fakes / "envs.fail").write_text(fail)
        out.write_text(text)
        await h.same(f"502 GET {path} command {label}", "GET", path, headers=h.headers(origin=None))
    (fakes / "envs.fail").write_text("")
    out.write_text(listing(*({"name": f"e{i}", "status": "running"} for i in range(205))))
    await h.same(f"GET {path} over 200 environments", "GET", path, headers=h.headers(origin=None))


async def release(h: Harness):
    for side in (h.a, h.b):
        os.symlink(shutil.which("bash"), side.root / "bin" / "bash")
        # `systemctl --user is-active` prints the state file; `start` exits with start.code and prints start.out.
        script(side.root / "bin" / "systemctl", f'd="{side.root}/release"; if [[ $2 == start ]]; then printf "%s" "$(<$d/start.out)"; exit "$(<$d/start.code)"; fi; printf "%s\\n" "$(<$d/state)"\n')
        state = side.root / "release"
        state.mkdir()
        (state / "start.out").write_text("")
        (state / "start.code").write_text("0")
        (state / "state").write_text("inactive")
        (state / "latest").write_text("1.2.3")
    path, update = "/api/release", "/api/release/update"
    await h.same(f"404 GET {path} with no installed release", "GET", path, headers=h.headers(origin=None))
    await h.same(f"404 POST {update} with no installed release", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        current = side.root / "xdg" / "nako" / "current"
        (current / "scripts").mkdir(parents=True)
        (current / "VERSION").write_text("1.2.3\n")
        # No repo= line: the release notes would ask GitHub, so they stay unknown (null).
        script(current / "scripts" / "install.sh", f'echo "checking"; printf "%s\\n" "$(<{side.root}/release/latest)"\n')
    await h.same(f"GET {path} up to date", "GET", path, headers=h.headers(origin=None))
    await guarded(h, "GET", path)
    await guarded(h, "POST", update)
    await h.same(f"409 POST {update} up to date", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        (side.root / "release" / "latest").write_text("1.3.0")
    await h.same(f"GET {path} cached check", "GET", path, headers=h.headers(origin=None))
    await h.same(f"GET {path}?check=0 still cached", "GET", path + "?check=0", headers=h.headers(origin=None))
    await h.same(f"GET {path}?check=1 newer release", "GET", path + "?check=1", headers=h.headers(origin=None))
    for side in (h.a, h.b):
        (side.root / "release" / "start.code").write_text("1")
        (side.root / "release" / "start.out").write_text("  no user bus  \n")
    await h.same(f"409 POST {update} job won't start", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        (side.root / "release" / "start.out").write_text("")
    await h.same(f"409 POST {update} job won't start, no output", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        (side.root / "release" / "start.code").write_text("0")
    await h.same(f"POST {update} starts the job", "POST", update, headers=h.headers())
    await h.same(f"GET {path} while updating", "GET", path, headers=h.headers(origin=None))
    await h.same(f"POST {update} while updating", "POST", update, headers=h.headers())


def answer(h, name, fn):
    """The same agent answer to one call on both sides (None: the agent has no such call)."""
    for side in (h.a, h.b):
        methods = side.client.peer.methods
        if fn is None:
            methods.pop(name, None)
            continue

        async def run(*args, _fn=fn):
            return _fn(*args)

        methods[name] = run


async def step(h, name, method, path, **options):
    """One request per side, plus the agent link frames it caused on each side."""
    before = (len(h.a.frames), len(h.b.frames))
    answers = await h.same(name, method, path, **options)
    a, b = h.a.frames[before[0]:], h.b.frames[before[1]:]
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y]
    if len(a) != len(b):
        diffs.append(f"frame count: python {len(a)} | front {len(b)}")
    h.result(f"{name}: agent link frames ({len(a)})", diffs)
    return answers


def state_db(home):
    """A session store with portal chats the search finds."""
    home.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(home / "state.db") as db:
        db.executescript(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, chat_id TEXT, started_at REAL NOT NULL, ended_at REAL, title TEXT, archived INTEGER NOT NULL DEFAULT 0);"
            "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1);"
        )
        for i, (title, text) in enumerate([("Garden", "planting tomatoes today"), ("Trip", "Tomatoes at the market\nMEDIA:/x.png"), ("Old", "nothing here")]):
            db.execute("INSERT INTO sessions (id, source, chat_id, started_at, title) VALUES (?, 'portal', ?, 1700000000, ?)", (f"s{i}", f"c{i}", title))
            db.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'user', ?, ?)", (f"s{i}", text, 1700000000 + i))


async def search(h: Harness):
    path = "/api/search"
    reads = {"headers": h.headers(origin=None)}
    await guarded(h, "GET", path + "?q=tomato")
    for label, q in {"no query": "", "one letter": "?q=a", "one letter in spaces": "?q=%20a%20", "one emoji": "?q=%F0%9F%98%80", "empty": "?q="}.items():
        await step(h, f"GET {path} {label}", "GET", path + q, **reads)
    await step(h, f"GET {path} agent has no session store", "GET", path + "?q=tomato", **reads)
    for side in (h.a, h.b):
        side.fake.search_home = side.root / "search-home"
        state_db(side.fake.search_home)
    for label, q in {"two letters": "?q=to", "a word": "?q=tomato", "upper case": "?q=TOMATO", "emoji and letter": "?q=%F0%9F%98%80x", "no match": "?q=zzz", "hidden line only": "?q=media"}.items():
        await step(h, f"GET {path} {label}", "GET", path + q, **reads)
    answer(h, "search_sessions", lambda q: (_ for _ in ()).throw(ValueError(f"bad query {q}")))
    await step(h, f"400 GET {path} agent refuses", "GET", path + "?q=tomato", **reads)


async def errors(h: Harness):
    path = "/api/errors"
    reads = {"headers": h.headers(origin=None)}
    await guarded(h, "GET", path)
    answer(h, "agent_errors", None)
    await step(h, f"400 GET {path} agent has no error log", "GET", path, **reads)
    answer(h, "agent_errors", lambda *args: [{"id": 7, "args": list(args), "at": 1700000000.5}])
    cursors = {
        "no cursor": "",
        "cursor 1": "?before=1",
        "cursor 2**53 - 1": f"?before={2**53 - 1}",
        "16 digits": "?before=1234567890123456",
        "shell off": "?shell=0",
        "shell off with a cursor": "?before=5&shell=0",
        "shell 1": "?shell=1",
        "shell no": "?shell=no",
    }
    for label, q in cursors.items():
        await step(h, f"GET {path} {label}", "GET", path + q, **reads)
    bad = {"empty cursor": "?before=", "cursor 0": "?before=0", "cursor 2**53": f"?before={2**53}", "17 digits": "?before=12345678901234567",
           "letters": "?before=abc", "a sign": "?before=%2B1", "a space": "?before=%201", "Arabic digit": "?before=%D9%A5", "a decimal point": "?before=1.5"}
    for label, q in bad.items():
        await step(h, f"400 GET {path} {label}", "GET", path + q, **reads)


async def timings(h: Harness):
    path = "/api/timings"
    reads = {"headers": h.headers(origin=None)}
    await guarded(h, "GET", path)
    await guarded(h, "GET", path + "/5")
    answer(h, "turn_timings", None)
    answer(h, "turn_timeline", None)
    await step(h, f"404 GET {path} agent records no timing", "GET", path, **reads)
    await step(h, f"404 GET {path}/5 agent records no timing", "GET", path + "/5", **reads)
    answer(h, "turn_timings", lambda *args: {"turns": [{"id": 1, "args": list(args)}]})
    good = {
        "no query": "",
        "a session": "?session=chat-1",
        "empty session": "?session=",
        "session of 200": "?session=" + "s" * 200,
        "200 emoji": "?session=" + "%F0%9F%98%80" * 200,
        "before 1.5": "?before=1.5",
        "before 5": "?before=5",
        "before 1e3": "?before=1e3",
        "before with spaces": "?before=%205%20",
        "before with an underscore": "?before=1_0",
        "before an Arabic digit": "?before=%D9%A5",
        "before just under 2**53": f"?before={2**53 - 1}",
        "empty before": "?before=",
    }
    for label, q in good.items():
        await step(h, f"GET {path} {label}", "GET", path + q, **reads)
    bad = {"session of 201": "?session=" + "s" * 201, "201 emoji": "?session=" + "%F0%9F%98%80" * 201, "before 0": "?before=0", "before negative": "?before=-1",
           "before 2**53": f"?before={2**53}", "before letters": "?before=abc", "before inf": "?before=inf", "before nan": "?before=nan"}
    for label, q in bad.items():
        await step(h, f"400 GET {path} {label}", "GET", path + q, **reads)
    answer(h, "turn_timings", lambda *args: (_ for _ in ()).throw(LookupError("gone")))
    await step(h, f"500 GET {path} agent fails another way", "GET", path, **reads)
    answer(h, "turn_timings", lambda *args: (_ for _ in ()).throw(ValueError("old Nako")))
    await step(h, f"404 GET {path} agent raises a ValueError", "GET", path, **reads)

    answer(h, "turn_timeline", lambda turn: {"turn": turn, "steps": [{"name": "model", "ms": 12.5}]})
    for label, turn in {"0": "0", "5": "5", "16 digits": "9999999999999999", "leading zeros": "007"}.items():
        await step(h, f"GET {path}/{{turn}} {label}", "GET", f"{path}/{turn}", **reads)
    for label, turn in {"17 digits": "12345678901234567", "letters": "abc", "a sign": "%2B5", "Arabic digit": "%D9%A5", "negative": "-5"}.items():
        await step(h, f"400 GET {path}/{{turn}} {label}", "GET", f"{path}/{turn}", **reads)
    answer(h, "turn_timeline", lambda turn: None)
    await step(h, f"404 GET {path}/5 no timing saved", "GET", path + "/5", **reads)


async def run(h: Harness):
    await environments(h)
    await release(h)
    await search(h)
    await errors(h)
    await timings(h)
