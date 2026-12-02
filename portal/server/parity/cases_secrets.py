"""The secrets reads (routes/secrets.ts), and the link tap under them (agent-link.ts).

Both fake agents hold the same vault and run into the same trouble; the frames each agent saw must
match, so the front made the same calls Python did and Python's own traffic on the relayed socket
is unchanged, tap calls in flight or not.
"""

from __future__ import annotations

import asyncio
import json

from harness import CALL_TIMEOUT, CHAT, CODE, FRAMES, TOKEN, Harness, compare_http, link_module
from conftest import Backend, HubOverLink
from portal.link import GatewayClient

VALUE = "s3cret-value-never-logged"
BIG = "b" * (30 * 1024 * 1024)
ELSEWHERE = "https://elsewhere.example.test"


def same_frames(h: Harness, name, a=None, b=None):
    a, b = (h.a.frames, h.b.frames) if a is None else (a, b)
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y]
    if len(a) != len(b):
        diffs.append(f"frame count: python {len(a)} | front {len(b)}")
    h.result(f"{name}: agent link frames ({len(a)})", diffs)


def vault(h, entries, trouble=None):
    for side in (h.a, h.b):
        side.fake.vault = None if entries is None else {n: {"value": v, "note": "a note", "origin": "you", "updated_at": 1_700_000_000.0} for n, v in entries.items()}
        side.fake.trouble = trouble or {}


def get(h, path):
    return lambda side: h.call(side, "GET", path, headers=h.headers(origin=None))


async def both(h, name, run):
    """`run(side)` on each side in turn; the answers must match."""
    answers = [await run(side) for side in (h.a, h.b)]
    h.result(name, compare_http(*answers, native=True))


async def reads(h: Harness):
    vault(h, {"API_TOKEN": VALUE, "ÜNICODE name": "ü"})
    await h.same("GET /api/secrets", "GET", "/api/secrets", headers=h.headers(origin=None))
    await h.same("HEAD /api/secrets", "HEAD", "/api/secrets", headers=h.headers(origin=None))
    await h.same("GET /api/secrets from another origin (reads aren't guarded)", "GET", "/api/secrets", headers=h.headers(origin=ELSEWHERE))
    await h.same("GET /api/secrets/{name}", "GET", "/api/secrets/API_TOKEN", headers=h.headers(origin=None))
    await h.same("HEAD /api/secrets/{name}", "HEAD", "/api/secrets/API_TOKEN", headers=h.headers(origin=None))
    await h.same("GET /api/secrets/{name} quoted unicode name", "GET", "/api/secrets/%C3%9CNICODE%20name", headers=h.headers(origin=None))
    await h.same("404 GET /api/secrets/{name} unknown name", "GET", "/api/secrets/NOPE", headers=h.headers(origin=None))
    for path in ("/api/secrets", "/api/secrets/API_TOKEN"):
        await h.same(f"401 GET {path} signed out", "GET", path, headers=h.headers(cookie=False, origin=None))
        await h.same(f"401 GET {path} unknown login", "GET", path, headers=h.headers(cookie=False, origin=None, extra={"Cookie": "__Host-portal=nope"}))
    vault(h, {})
    await h.same("GET /api/secrets empty vault", "GET", "/api/secrets", headers=h.headers(origin=None))
    vault(h, None)
    await h.same("404 GET /api/secrets without the plugin", "GET", "/api/secrets", headers=h.headers(origin=None))
    await h.same("404 GET /api/secrets/{name} without the plugin", "GET", "/api/secrets/API_TOKEN", headers=h.headers(origin=None))


async def agent_errors(h: Harness):
    vault(h, {"API_TOKEN": VALUE}, {"REFUSED": ("value", "That name is refused"), "BROKEN": ("other", "the vault broke")})
    await h.same("400 an agent ValueError comes back as its message", "GET", "/api/secrets/REFUSED", headers=h.headers(origin=None))
    await h.same("500 any other agent error", "GET", "/api/secrets/BROKEN", headers=h.headers(origin=None))
    vault(h, {"API_TOKEN": BIG})
    await h.same("a 30 MiB answer from the agent", "GET", "/api/secrets/API_TOKEN", headers=h.headers(origin=None))


async def in_flight(h: Harness):
    """A slow call, then a fast one and a forwarded Python read while it waits: answers out of order."""
    vault(h, {"SLOW": "slow-value", "FAST": "fast-value"}, {"SLOW": ("slow", 1.5)})
    runs = []
    for side in (h.a, h.b):
        slow = asyncio.ensure_future(get(h, "/api/secrets/SLOW")(side))
        await asyncio.sleep(0.4)
        fast = await get(h, "/api/secrets/FAST")(side)
        python = await get(h, f"/api/sessions/{CHAT}")(side)
        runs.append((await slow, fast, python, slow.done()))
    (sa, fa, pa, _), (sb, fb, pb, _) = runs
    h.result("two tap calls answered out of order: the slow one", compare_http(sa, sb, native=True))
    h.result("two tap calls answered out of order: the fast one", compare_http(fa, fb, native=True))
    h.result("a forwarded agent read while a tap call waits", compare_http(pa, pb, native=h.native("GET", f"/api/sessions/{CHAT}")))


async def slow(h: Harness):
    vault(h, {"SLOW": "slow-value"}, {"SLOW": ("slow", CALL_TIMEOUT + 1)})
    await h.same(f"504 an agent answer past the {CALL_TIMEOUT}s call timeout", "GET", "/api/secrets/SLOW", headers=h.headers(origin=None))
    # The late answer reaches both servers after the request ended; neither may trip on it.
    await asyncio.sleep(2)
    vault(h, {"API_TOKEN": VALUE})
    await h.same("GET /api/secrets/{name} after a late answer", "GET", "/api/secrets/API_TOKEN", headers=h.headers(origin=None))


async def dropped(h: Harness):
    vault(h, {"SLOW": "slow-value"}, {"SLOW": ("slow", 2)})

    async def drop(side):
        waiting = asyncio.ensure_future(get(h, "/api/secrets/SLOW")(side))
        await asyncio.sleep(0.5)
        await side.hang_up()
        answer = await waiting
        await side.dial(side.agents)
        return answer

    await both(h, "503 the agent drops mid-call", drop)

    async def offline(side):
        await side.hang_up()
        answers = [await get(h, path)(side) for path in ("/api/secrets", "/api/secrets/SLOW")]
        await side.dial(side.agents)
        return answers

    answers = [await offline(side) for side in (h.a, h.b)]
    for path, a, b in zip(("/api/secrets", "/api/secrets/{name}"), *answers, strict=True):
        h.result(f"503 GET {path} with no agent connected", compare_http(a, b, native=True))
    vault(h, {"API_TOKEN": VALUE})
    await h.same("GET /api/secrets/{name} after the agent dials back", "GET", "/api/secrets/API_TOKEN", headers=h.headers(origin=None))


async def second_agent(h: Harness):
    """A Bun agent dials in beside the Python one: calls follow the owner's pick, and fall back when it goes."""
    vault(h, {"API_TOKEN": VALUE})
    seconds = []
    for side in (h.a, h.b):
        fake = type(side.fake)()
        fake.vault = {"ON_BUN": {"value": "bun-value", "note": "", "origin": "you", "updated_at": 1_700_000_000.0}}
        client = GatewayClient(side.local + link_module.GATEWAY_PATH + "?backend=bun", TOKEN, CODE, Backend(fake))
        fake.hub = HubOverLink(client)
        frames = []
        FRAMES.set(frames)
        task = asyncio.get_running_loop().create_task(client.run(side.agents))
        await asyncio.wait_for(client.connected_event.wait(), 10)
        await asyncio.sleep(0.3)
        seconds.append((task, frames))
    await h.same("GET /api/secrets with a second agent connected, python still picked", "GET", "/api/secrets", headers=h.headers(origin=None))
    await h.same("POST /api/backend picks the bun agent", "POST", "/api/backend", headers=h.headers(), json={"backend": "bun"})
    await h.same("GET /api/secrets goes to the picked agent", "GET", "/api/secrets", headers=h.headers(origin=None))
    await h.same("GET /api/secrets/{name} goes to the picked agent", "GET", "/api/secrets/ON_BUN", headers=h.headers(origin=None))
    for task, _ in seconds:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    await asyncio.sleep(0.5)
    await h.same("GET /api/secrets falls back to the python agent when the pick goes", "GET", "/api/secrets", headers=h.headers(origin=None))
    for side in (h.a, h.b):
        FRAMES.set(side.frames)
    same_frames(h, "the second agent", seconds[0][1], seconds[1][1])


def never_logged(h: Harness):
    """A secret's value shows up in no log on either side."""
    diffs = []
    for side in (h.a, h.b):
        for log in side.logs:
            log.flush()
            if VALUE.encode() in open(log.name, "rb").read():
                diffs.append(f"{side.name}: {log.name} holds a secret value")
    h.result("secret values stay out of both sides' logs", diffs)


async def run(h: Harness):
    await reads(h)
    await agent_errors(h)
    await in_flight(h)
    await slow(h)
    await dropped(h)
    await second_agent(h)
    same_frames(h, "secrets")
    never_logged(h)
    vault(h, {})
