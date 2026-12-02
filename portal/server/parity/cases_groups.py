"""The app's group routes (routes/groups.ts): list, create, read, overview, spawn, broadcast, archive-idle, update, remove.

Forwarded on both sides until the chat core flips; then the front answers them and these must still match.
A new group's id is random on each server, so groups compared by body are seeded into both databases
with fixed ids, and the one created through the route is compared with its id masked.
"""

from __future__ import annotations

import asyncio
import re
import sqlite3

from harness import BIG, CHAT, Harness, compare_http

GROUP_ID = "0123456789ab"
ELSEWHERE = "https://elsewhere.example.test"


def seed(h):
    """The same group on both sides: CHAT in it as its lead, with a goal."""
    for side in (h.a, h.b):
        with sqlite3.connect(side.data / "portal.db") as db:
            db.execute(
                "INSERT INTO chat_groups (id, name, color, goal, lead_session, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (GROUP_ID, "Parity group", "green", "keep the parity green", CHAT, 1700000000.5),
            )
            db.execute("INSERT INTO chat_group_members (chat, group_id) VALUES (?, ?)", (f"chat-{CHAT}", GROUP_ID))


def clocked(body):
    """Each server answers with its own clock: an overview's `now`, a PR link's `linked_at`, and the fake agent's stamp on a chat spawned during the run."""
    return re.sub(rb'"(now|linked_at|last_active|started_at)": [0-9.e+-]+', rb'"\1": <clock>', body)


async def masked(h, name, method, path, **options):
    """One request per side; any id the answer gives a new group is masked before comparing."""
    answers = []
    for side in (h.a, h.b):
        status, headers, body = await h.call(side, method, path, **options)
        # A group made through the route has a random id on each side.
        body = re.sub(rb'"id": "(?!' + GROUP_ID.encode() + rb')[0-9a-f]{12}"', b'"id": "<id>"', body)
        body = clocked(body)
        answers.append((status, [(k, v) for k, v in headers if k.lower() != b"content-length"], body))
    diffs = compare_http(*answers, native=h.native(method, path))
    if diffs and answers[0][2] != answers[1][2]:
        a, b = answers[0][2], answers[1][2]
        at = next((i for i in range(min(len(a), len(b))) if a[i] != b[i]), min(len(a), len(b)))
        diffs.append(f"first difference at byte {at}: python {a[max(0, at - 80):at + 80]!r} | front {b[max(0, at - 80):at + 80]!r}")
    h.result(name, diffs)


CHAT_ID = re.compile(r"\b[0-9a-f]{16}\b")
# The fake agent stamps a chat spawned during the run with its own clock.
STAMP = re.compile(r"('started_at'|'last_active'): [0-9.e+-]+")


def turns_open(frames):
    """Turns the fake agent started on this link and hasn't finished yet."""
    calls = [frame[1].get("call") for frame in frames if frame[0] == "sent" and isinstance(frame[1], dict)]
    return calls.count("turn_started") - calls.count("turn_finished")


async def quiet_links(h, mark, idle=1.0, limit=30.0):
    """Waits until every chat these cases started has finished its turn on both sides and neither
    agent link has carried a frame for `idle` seconds, so no reply still streaming lands in the next
    piece's frames."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + limit
    seen = None
    since = loop.time()
    while loop.time() < deadline:
        now = tuple(len(side.frames) for side in (h.a, h.b))
        if now != seen:
            seen, since = now, loop.time()
        elif loop.time() - since >= idle and all(turns_open(side.frames[mark[side.name]:]) <= 0 for side in (h.a, h.b)):
            return
        await asyncio.sleep(0.05)
    raise TimeoutError("the agent links didn't go quiet")


async def settled(h, mark, idle=0.3):
    """After a step that starts or stops a turn (a spawn, a message, a stop): waits until that turn
    has ended on both sides before the next compared read, so neither side reads it mid-turn."""
    await quiet_links(h, mark, idle=idle)


def settle_frames(h, name, mark):
    """Compares the agent link frames these cases caused, then takes them out of the shared log.

    Python makes two of them in no fixed order (a group's thread list asks for the open and the
    archived chats at once) and names each spawned chat with a random id, so they're compared as a
    sorted list with chat ids masked. Later pieces compare the whole log from the start; removing
    these keeps that log exactly what it was before the group cases ran.
    """
    found = [sorted(STAMP.sub(r"\1: <clock>", CHAT_ID.sub("<chat>", repr(frame))) for frame in side.frames[mark[side.name]:]) for side in (h.a, h.b)]
    def at(x, y):
        i = next((k for k in range(min(len(x), len(y))) if x[k] != y[k]), min(len(x), len(y)))
        return f"python …{x[max(0, i - 120):i + 120]} | front …{y[max(0, i - 120):i + 120]}"

    diffs = [f"frame {i}: {at(x, y)}" for i, (x, y) in enumerate(zip(*found, strict=False)) if x != y][:4]
    if len(found[0]) != len(found[1]):
        diffs.append(f"frame count: python {len(found[0])} | front {len(found[1])}")
    h.result(f"{name}: agent link frames ({len(found[0])})", diffs)
    for side in (h.a, h.b):
        del side.frames[mark[side.name]:]


async def run(h: Harness):
    mark = {side.name: len(side.frames) for side in (h.a, h.b)}
    try:
        await cases(h, mark)
    finally:
        await quiet_links(h, mark)
        settle_frames(h, "groups", mark)


async def cases(h: Harness, mark):
    seed(h)
    write = {"headers": h.headers()}
    read = {"headers": h.headers(origin=None)}
    await masked(h, "GET /api/groups", "GET", "/api/groups", **read)
    await masked(h, "GET /api/groups/{g}", "GET", f"/api/groups/{GROUP_ID}", **read)
    await masked(h, "GET /api/groups/{g}/overview by name", "GET", "/api/groups/parity%20GROUP/overview", **read)
    await masked(h, "404-ish GET /api/groups/{g} unknown", "GET", "/api/groups/nope", **read)
    await masked(h, "POST /api/groups", "POST", "/api/groups", json={"name": "Made here", "goal": "a goal"}, **write)
    await masked(h, "POST /api/groups taken name", "POST", "/api/groups", json={"name": "made HERE"}, **write)
    await masked(h, "POST /api/groups bad color", "POST", "/api/groups", json={"name": "Other", "color": "pink"}, **write)
    await masked(h, "POST /api/groups/{g} rename", "POST", "/api/groups/Made%20here", json={"name": "Renamed", "color": "red", "goal": None}, **write)
    await masked(h, "POST /api/sessions/{s}/group", "POST", f"/api/sessions/{BIG}/group", json={"group": "Parity group"}, **write)
    await masked(h, "POST /api/sessions/{s}/group bad id", "POST", "/api/sessions/bad%20id/group", json={"group": "Parity group"}, **write)
    await masked(h, "GET /api/groups with members", "GET", "/api/groups", **read)
    await masked(h, "POST /api/groups/{g}/spawn dry run", "POST", f"/api/groups/{GROUP_ID}/spawn", json={"text": "count bins", "dry_run": True}, **write)
    await masked(h, "POST /api/groups/{g}/spawn", "POST", f"/api/groups/{GROUP_ID}/spawn", json={"text": "count bins", "title": "bins"}, **write)
    await settled(h, mark)
    await masked(h, "POST /api/groups/{g}/spawn empty", "POST", f"/api/groups/{GROUP_ID}/spawn", json={"text": " "}, **write)
    await masked(h, "POST /api/groups/{g}/broadcast dry run", "POST", f"/api/groups/{GROUP_ID}/broadcast", json={"text": "status?", "dry_run": True}, **write)
    await masked(h, "POST /api/groups/{g}/broadcast to one", "POST", f"/api/groups/{GROUP_ID}/broadcast", json={"text": "status?", "sessions": [BIG]}, **write)
    await settled(h, mark)
    await masked(h, "POST /api/groups/{g}/broadcast bad scope", "POST", f"/api/groups/{GROUP_ID}/broadcast", json={"text": "x", "scope": "all"}, **write)
    await masked(h, "POST /api/groups/{g}/archive-idle dry run", "POST", f"/api/groups/{GROUP_ID}/archive-idle", json={"dry_run": True}, **write)
    await masked(h, "POST /api/groups/{g}/archive-idle no body", "POST", f"/api/groups/{GROUP_ID}/archive-idle", json={"sessions": [], "dry_run": True}, **write)
    await masked(h, "GET /api/groups/{g} after spawn", "GET", f"/api/groups/{GROUP_ID}", **read)
    for method, path in (("GET", "/api/groups"), ("POST", "/api/groups"), ("POST", f"/api/groups/{GROUP_ID}/spawn")):
        await masked(h, f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False), json={})
    await masked(h, "403 POST /api/groups bad origin", "POST", "/api/groups", headers=h.headers(origin=ELSEWHERE), json={"name": "x"})
    await masked(h, "POST /api/groups/{g}/remove", "POST", "/api/groups/Renamed/remove", json={}, **write)
    await masked(h, "POST /api/groups/{g}/remove again", "POST", "/api/groups/Renamed/remove", json={}, **write)
    await masked(h, "POST /api/sessions/{s}/group out", "POST", f"/api/sessions/{BIG}/group", json={"group": None}, **write)
