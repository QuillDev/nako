"""The secrets list (routes/secrets.ts), the first native route that calls the agent through the link tap.

Both fake agents hold the same vault; the frames each agent saw must match, so the front made the
same call Python did, and Python's own traffic on the relayed socket is unchanged.
"""

from __future__ import annotations

from harness import Harness


def same_frames(h: Harness, name):
    a, b = h.a.frames, h.b.frames
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y]
    if len(a) != len(b):
        diffs.append(f"frame count: python {len(a)} | front {len(b)}")
    h.result(f"{name}: agent link frames ({len(a)})", diffs)


async def run(h: Harness):
    for side in (h.a, h.b):
        side.fake.vault = {"API_TOKEN": {"value": "s3cret-value", "note": "a note", "origin": "you", "updated_at": 1_700_000_000.0}}
    await h.same("GET /api/secrets", "GET", "/api/secrets", headers=h.headers(origin=None))
    await h.same("HEAD /api/secrets", "HEAD", "/api/secrets", headers=h.headers(origin=None))
    await h.same("401 GET /api/secrets signed out", "GET", "/api/secrets", headers=h.headers(cookie=False, origin=None))
    for side in (h.a, h.b):
        side.fake.vault = None
    await h.same("404 GET /api/secrets without the plugin", "GET", "/api/secrets", headers=h.headers(origin=None))
    for side in (h.a, h.b):
        side.fake.vault = {}
    same_frames(h, "secrets")
