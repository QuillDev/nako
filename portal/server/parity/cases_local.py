"""The loopback API (routes/local.ts): the token guard, sessions, PR links and the group routes as the
agent's tools and nako-spawn call them. Their answers are parsed by the agent, so bytes must match.
Forwarded on both sides until the chat core flips.
"""

from __future__ import annotations

import asyncio
import re

from harness import BIG, CHAT, TOKEN, Harness, compare_http

GROUP_ID = "0123456789ab"  # seeded by cases_groups.py, which runs first


def clocked(body):
    """Each server answers with its own clock: an overview's `now`, a PR link's `linked_at`, and the fake agent's stamp on a chat spawned during the run."""
    return re.sub(rb'"(now|linked_at|last_active|started_at)": [0-9.e+-]+', rb'"\1": <clock>', body)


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
        settle_frames(h, "loopback", mark)


async def cases(h: Harness, mark):
    auth = {"headers": {"Authorization": f"Bearer {TOKEN}"}}

    async def same(name, method, path, **options):
        answers = [await h.call(side, method, path, local=True, **{**auth, **options}) for side in (h.a, h.b)]
        # Each server answers with its own clock (an overview's `now`, a PR link's `linked_at`, and the fake agent's stamp on a chat spawned during the run); the length follows it.
        answers = [(status, [(k, v) for k, v in headers if k.lower() != b"content-length"], clocked(body)) for status, headers, body in answers]
        h.result(f"loopback {name}", compare_http(*answers, native=h.native(method, path, True)))

    await h.same("loopback 401 no token", "GET", "/groups", local=True)
    await h.same("loopback 401 wrong token", "GET", "/groups", local=True, headers={"Authorization": "Bearer nope"})
    await same("405 PUT /groups", "PUT", "/groups")
    await same("404 /nowhere", "GET", "/nowhere")
    await same("GET /sessions/{s}", "GET", f"/sessions/{CHAT}")
    await same("GET /sessions/{s} last and tools", "GET", f"/sessions/{CHAT}?last=1&tools=3")
    await same("GET /sessions/{s} bad last", "GET", f"/sessions/{CHAT}?last=x")
    await same("GET /sessions/{s} unknown", "GET", "/sessions/20261024_000000_ffffff")
    await same("GET /sessions/{s} bad id", "GET", "/sessions/bad%20id")
    await same("POST /sessions", "POST", "/sessions", json={"text": "hand this off", "title": "handed", "from": CHAT})
    await settled(h, mark)
    await same("POST /sessions empty", "POST", "/sessions", json={"text": "  "})
    await same("POST /sessions not JSON", "POST", "/sessions", body=b"{")
    await same("POST /sessions/{s}/messages", "POST", f"/sessions/{BIG}/messages", json={"text": "a follow-up", "from": CHAT})
    await settled(h, mark)
    await same("POST /sessions/{s}/stop", "POST", f"/sessions/{BIG}/stop")
    await settled(h, mark)
    await same("POST /sessions/{s}/handoff unknown", "POST", "/sessions/20261024_000000_ffffff/handoff")
    await same("POST /sessions/{s}/meta", "POST", f"/sessions/{CHAT}/meta", json={"task_state": "waiting", "summary": "on hold"})
    await same("POST /sessions/{s}/meta not an object", "POST", f"/sessions/{CHAT}/meta", json=[1])
    await same("POST /sessions/{s}/group", "POST", f"/sessions/{CHAT}/group", json={"group": GROUP_ID})
    await same("POST /sessions/{s}/prs", "POST", f"/sessions/{CHAT}/prs", json={"pr": "acme/widgets#7", "title": "Fix it"})
    await same("POST /sessions/{s}/prs url", "POST", f"/sessions/{CHAT}/prs", json={"url": "https://github.com/acme/widgets/pull/8", "state": "MERGED"})
    await same("POST /sessions/{s}/prs bad", "POST", f"/sessions/{CHAT}/prs", json={"repo": "bad", "number": 1})
    await same("DELETE /sessions/{s}/prs/{o}/{r}/{n}", "DELETE", f"/sessions/{CHAT}/prs/acme/widgets/7")
    await same("DELETE /sessions/{s}/prs/{o}/{r}/{n} again", "DELETE", f"/sessions/{CHAT}/prs/acme/widgets/7")
    await same("GET /groups", "GET", "/groups")
    await same("GET /groups/{g}", "GET", f"/groups/{GROUP_ID}")
    await same("GET /groups/{g}/overview", "GET", f"/groups/{GROUP_ID}/overview")
    await same("POST /groups taken", "POST", "/groups", json={"name": "Parity group"})
    await same("POST /groups/{g}", "POST", f"/groups/{GROUP_ID}", json={"goal": "still green"})
    await same("POST /groups/{g}/spawn dry run", "POST", f"/groups/{GROUP_ID}/spawn", json={"text": "x", "dry_run": True})
    await same("POST /groups/{g}/broadcast dry run", "POST", f"/groups/{GROUP_ID}/broadcast", json={"text": "x", "dry_run": True})
    await same("POST /groups/{g}/archive-idle dry run", "POST", f"/groups/{GROUP_ID}/archive-idle", json={"dry_run": True})
    await same("POST /groups/{g}/remove unknown", "POST", "/groups/nope/remove", json={})
