"""The agent-backed reads and settings (routes/agent.ts): profile list, model options, usage and resets,
turn timings, votes, agent errors and commands.

Each route is checked signed out, with a bad origin for writes, through every refusal and limit, and
with the fake agent's own answers (a refusal, nothing, an odd shape). The agent link frames both fakes
saw are compared at the end, so the front also makes the same calls with the same arguments.
"""

from __future__ import annotations

import json

from harness import Harness

ELSEWHERE = "https://elsewhere.example.test"


def both(h, change):
    for side in (h.a, h.b):
        change(side.fake)


async def signed_out(h, method, path, **options):
    await h.same(f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False, origin=None if method == "GET" else "https://portal.example.test"), **options)
    await h.same(f"401 {method} {path} unknown login", method, path, headers=h.headers(cookie=False, extra={"Cookie": "__Host-portal=nope"}), **options)
    if method == "POST":
        await h.same(f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)
        await h.same(f"403 {method} {path} no origin", method, path, headers=h.headers(origin=None), **options)
    else:
        await h.same(f"HEAD {path}", "HEAD", path, headers=h.headers(origin=None))


async def get(h, name, path):
    await h.same(f"GET {path} {name}".strip(), "GET", path, headers=h.headers(origin=None))


async def simple_reads(h):
    for path in ("/api/profile", "/api/commands", "/api/usage"):
        await get(h, "", path)
        await signed_out(h, "GET", path)
    both(h, lambda f: setattr(f, "usage_rows", []))
    await get(h, "no accounts", "/api/usage")
    both(h, lambda f: setattr(f, "model_controls", False))
    await get(h, "404 model-controls off", "/api/usage")
    both(h, lambda f: setattr(f, "model_controls", True))
    both(h, lambda f: setattr(f, "usage_rows", None))


async def model_options(h):
    path = "/api/model/options"
    await signed_out(h, "GET", path + "?provider=big&model=large")
    cases = {
        "a known model": "?provider=big&model=large",
        "400 unknown model (the agent refuses)": "?provider=big&model=nope",
        "400 no provider": "?model=large",
        "400 no model": "?provider=big",
        "400 empty provider": "?provider=&model=large",
        "400 neither": "",
        "first of repeated params": "?provider=big&provider=x&model=large",
        "unicode": "?provider=%C3%A9&model=%F0%9F%98%80",
    }
    for name, query in cases.items():
        await get(h, name, path + query)


async def use_reset(h):
    path = "/api/usage/reset"
    await signed_out(h, "POST", path, json={"provider": "openai-codex"})
    rows = [{"provider": "openai-codex", "label": "Codex", "accounts": [
        {"label": "home", "windows": [{"label": "Week", "used_percent": 80.0}], "note": None, "resets": {"available": 2, "usable": True}},
        {"label": "idle", "windows": [], "note": None, "resets": {"available": 1, "usable": False}},
        {"label": "empty", "windows": [], "note": None, "resets": {"available": 0, "usable": False}},
        {"label": "granted", "windows": [], "note": None, "resets": {"available": 2, "usable": True, "options": [
            {"id": "g1", "available": 1, "usable": True}, {"id": "g2", "available": 1, "usable": False}]}},
    ]}]
    both(h, lambda f: setattr(f, "usage_rows", json.loads(json.dumps(rows))))
    bodies = {
        "redeems": {"provider": "openai-codex", "account": "home", "force": True},
        "provider padded with spaces": {"provider": "  openai-codex  ", "account": "home"},
        "400 nothing to reset": {"provider": "openai-codex", "account": "idle"},
        "400 no credits banked": {"provider": "openai-codex", "account": "empty"},
        "a named grant": {"provider": "openai-codex", "account": "granted", "grant": "g1"},
        "400 a grant that can't be used": {"provider": "openai-codex", "account": "granted", "grant": "g2"},
        "400 an unknown grant": {"provider": "openai-codex", "account": "granted", "grant": "zz"},
        "a grant that isn't a string is dropped": {"provider": "openai-codex", "account": "home", "grant": 5},
        "400 unknown account (the agent refuses)": {"provider": "openai-codex", "account": "nobody"},
        "account not a string reads as any": {"provider": "openai-codex", "account": 7},
        "400 provider without resets (the agent refuses)": {"provider": "big"},
        "400 no provider": {},
        "400 provider null": {"provider": None},
        "400 provider a number": {"provider": 5},
        "400 provider empty": {"provider": ""},
        "400 provider only spaces": {"provider": " \t\n"},
        "400 force a string": {"provider": "openai-codex", "force": "yes"},
        "400 force a number": {"provider": "openai-codex", "force": 1},
        "400 force null": {"provider": "openai-codex", "force": None},
        "force false": {"provider": "openai-codex", "account": "home", "force": False},
        "400 body a list": ["openai-codex"],
        "400 body a string": "openai-codex",
        "400 body null": None,
    }
    for name, body in bodies.items():
        await h.same(f"POST {path} {name}", "POST", path, headers=h.headers(), json=body)
        await get(h, f"after {name}", "/api/usage")
    await h.same(f"400 POST {path} not JSON", "POST", path, headers=h.headers(), body=b"{")
    await h.same(f"400 POST {path} empty body", "POST", path, headers=h.headers(), body=b"")
    both(h, lambda f: setattr(f, "model_controls", False))
    await h.same(f"404 POST {path} model-controls off", "POST", path, headers=h.headers(), json={"provider": "openai-codex"})
    both(h, lambda f: setattr(f, "model_controls", True))
    # The agent's answer as is: a message that isn't a string, and no providers after.
    both(h, lambda f: setattr(f, "use_reset", lambda *a: {"redeemed": True, "message": 5}))
    both(h, lambda f: setattr(f, "usage_rows", []))
    await h.same(f"POST {path} redeemed, message a number, no providers", "POST", path, headers=h.headers(), json={"provider": "x"})
    both(h, lambda f: setattr(f, "use_reset", lambda *a: {"redeemed": 0, "message": ""}))
    await h.same(f"400 POST {path} not redeemed, empty message", "POST", path, headers=h.headers(), json={"provider": "x"})
    both(h, lambda f: setattr(f, "use_reset", lambda *a: ["redeemed"]))
    await h.same(f"500 POST {path} the agent answers a list", "POST", path, headers=h.headers(), json={"provider": "x"})
    both(h, lambda f: f.__dict__.pop("use_reset", None))
    both(h, lambda f: setattr(f, "usage_rows", None))


async def errors(h):
    path = "/api/errors"
    await signed_out(h, "GET", path)
    cases = {
        "": "",
        "shell off": "?shell=0",
        "shell other": "?shell=1",
        "cursor 1 (lowest)": "?before=1",
        "400 cursor 0": "?before=0",
        "cursor 2**53 - 1": f"?before={2**53 - 1}",
        "400 cursor 2**53": f"?before={2**53}",
        "cursor 16 digits": "?before=0000000000000001",
        "400 cursor 17 digits": "?before=00000000000000001",
        "400 cursor negative": "?before=-5",
        "400 cursor not a number": "?before=abc",
        "400 cursor non-ASCII digits": "?before=%D9%A1",
        "cursor empty": "?before=",
        "cursor and shell off": "?before=42&shell=0",
    }
    for name, query in cases.items():
        await get(h, name, path + query)


async def timings(h):
    path = "/api/timings"
    await signed_out(h, "GET", path)
    cases = {
        "": "",
        "one chat": "?session=abc",
        "session 200 chars": "?session=" + "s" * 200,
        "400 session 201 chars": "?session=" + "s" * 201,
        "session 200 emoji": "?session=" + "%F0%9F%98%80" * 200,
        "400 session 201 emoji": "?session=" + "%F0%9F%98%80" * 201,
        "cursor a float": "?before=1700000000.5",
        "cursor a whole number": "?before=5",
        "cursor with underscores and spaces": "?before=%201_000%20",
        "cursor in exponent form": "?before=1e3",
        "cursor just under 2**53": f"?before={2**53 - 2}",
        "400 cursor 2**53": f"?before={2**53}",
        "400 cursor 0": "?before=0",
        "400 cursor negative": "?before=-1",
        "400 cursor not a number": "?before=abc",
        "400 cursor nan": "?before=nan",
        "400 cursor inf": "?before=inf",
        "cursor empty": "?before=",
    }
    for name, query in cases.items():
        await get(h, name, path + query)
    turns = {"a turn": "/7", "404 no timing for that turn": "/404", "400 not a number": "/abc", "turn 16 digits": "/" + "1" * 16,
             "400 turn 17 digits": "/" + "1" * 17, "400 non-ASCII digits": "/%D9%A1", "turn past 2**53": "/9007199254740993"}
    await signed_out(h, "GET", path + "/7")
    for name, suffix in turns.items():
        await get(h, name, path + suffix)
    both(h, lambda f: setattr(f, "keeps_timings", False))
    await get(h, "404 a Nako that records none", path)
    await get(h, "404 a Nako that records none", path + "/7")
    both(h, lambda f: setattr(f, "keeps_timings", True))


async def votes(h):
    path = "/api/votes"
    await signed_out(h, "GET", path)
    cases = {
        "": "",
        "a platform": "?platform=discord",
        "platform 20 letters": "?platform=" + "a" * 20,
        "400 platform 21 letters": "?platform=" + "a" * 21,
        "400 platform upper case": "?platform=Discord",
        "400 platform with a digit": "?platform=a1",
        "up": "?vote=up",
        "down": "?vote=down",
        "other vote": "?vote=sideways",
        "cursor": "?before=1700000000.25",
        "400 cursor 0": "?before=0",
        "400 cursor bad": "?before=x",
        "all": "?platform=slack&vote=down&before=12",
    }
    for name, query in cases.items():
        await get(h, name, path + query)


async def run(h: Harness):
    await simple_reads(h)
    await model_options(h)
    await use_reset(h)
    await errors(h)
    await timings(h)
    await votes(h)
    # The agents behind each server must have seen the same calls, with the same arguments, in the same order.
    a, b = h.a.frames, h.b.frames
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y]
    if len(a) != len(b):
        diffs.append(f"frame count: python {len(a)} | front {len(b)}")
    h.result(f"agent link frames after the agent routes ({len(a)} frames)", diffs)
