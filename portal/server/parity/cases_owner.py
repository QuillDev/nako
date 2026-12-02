"""Who-am-I, the backend picker, the gateway restart panel and the profile switch (routes/owner.ts).

Forwarded on both sides until the flip; then the front answers them and these must still match. The
restart panel is only read and refused here: a started restart would launch a real machine job.
"""

from __future__ import annotations

from harness import Harness

ELSEWHERE = "https://elsewhere.example.test"


async def signed_out(h, method, path, **options):
    await h.same(f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False, origin=None if method == "GET" else "https://portal.example.test"), **options)
    if method == "POST":
        await h.same(f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)


async def me(h):
    await h.same("GET /api/me signed in", "GET", "/api/me", headers=h.headers(origin=None))
    await h.same("GET /api/me unknown login", "GET", "/api/me", headers=h.headers(cookie=False, origin=None, extra={"Cookie": "__Host-portal=nope"}))
    await h.same("HEAD /api/me", "HEAD", "/api/me", headers=h.headers(origin=None))


async def backend(h):
    await h.same("GET /api/backend", "GET", "/api/backend", headers=h.headers(origin=None))
    for name, body in {"unknown backend": "{\"backend\": \"perl\"}", "no backend": "{}", "bad json": "{"}.items():
        await h.same(f"POST /api/backend {name}", "POST", "/api/backend", headers=h.headers(extra={"Content-Type": "application/json"}), body=body.encode())
    await h.same("POST /api/backend not an object", "POST", "/api/backend", headers=h.headers(), json=[])
    await h.same("POST /api/backend the connected one", "POST", "/api/backend", headers=h.headers(), json={"backend": "python"})
    await signed_out(h, "GET", "/api/backend")
    await signed_out(h, "POST", "/api/backend", json={"backend": "python"})


async def restart(h):
    await h.same("GET /api/gateway/restart", "GET", "/api/gateway/restart", headers=h.headers(origin=None))
    for name, body in {"cancel with nothing waiting": '{"action": "cancel"}', "unknown action": '{"action": "explode"}', "not an object": "[]", "bad json": "{", "pause nothing": '{"action": "pause", "turn": "t1"}'}.items():
        await h.same(f"POST /api/gateway/restart {name}", "POST", "/api/gateway/restart", headers=h.headers(extra={"Content-Type": "application/json"}), body=body.encode())
    await signed_out(h, "GET", "/api/gateway/restart")
    await signed_out(h, "POST", "/api/gateway/restart", json={"action": "cancel"})


async def profile(h):
    for name, body in {"unknown profile": "{\"profile\": \"nope\"}", "bad json": "{"}.items():
        await h.same(f"POST /api/profile {name}", "POST", "/api/profile", headers=h.headers(extra={"Content-Type": "application/json"}), body=body.encode())
    await h.same("POST /api/profile not an object", "POST", "/api/profile", headers=h.headers(), json=[])
    # A switch that succeeds clears the hub's inboxes, so the next chat list asks the agent for every
    # chat, the ones other pieces spawned with random ids too; that would break their frame checks.
    # routes/parity/owner.test.ts covers the switch itself.
    await signed_out(h, "POST", "/api/profile", json={"profile": "work"})


async def run(h: Harness):
    await me(h)
    await backend(h)
    await restart(h)
    await profile(h)
