"""What no route answers: aiohttp's own 404, its 405 with Allow, and refused socket handshakes, on both
listeners. With `"front": true` the front forwards these to Python; with `--alone` it answers them
itself, so these cases are what proves its answers.
"""

from __future__ import annotations

import asyncio
import re

from harness import HOST, KNOWN_DIFFERENCES, ORIGIN, TOKEN, Harness, compare_http

UPGRADE = {"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="}
DATE = re.compile(rb"\r\nDate: [^\r]*", re.IGNORECASE)


async def raw(url, request: bytes):
    """One request written by hand; everything the server writes until it closes, or goes quiet for a second."""
    host, port = url.removeprefix("http://").split(":")
    reader, writer = await asyncio.open_connection(host, int(port))
    writer.write(request)
    await writer.drain()
    out = b""
    try:
        while chunk := await asyncio.wait_for(reader.read(65536), 1.0):
            out += chunk
        out += b"<closed>"
    except TimeoutError:
        out += b"<open>"
    writer.close()
    return out


def wire(answer: bytes):
    """The answer's bytes with the clock taken out, header names lower-cased (HTTP doesn't care), in order."""
    head, _, body = answer.partition(b"\r\n\r\n")
    status, *lines = DATE.sub(b"", head).split(b"\r\n")
    headers = sorted(line.split(b":", 1)[0].lower() + b":" + line.split(b":", 1)[1] for line in lines)
    return status, headers, body


async def run(h: Harness):
    public = h.headers(origin=ORIGIN)
    for method in ("PUT", "PATCH", "OPTIONS", "DELETE", "POST"):
        await h.same(f"unlisted: {method} /api/me (405, Allow)", method, "/api/me", headers=public)
        await h.same(f"unlisted: {method} /nowhere (405 from the catch-all)", method, "/nowhere", headers=public)
        await h.same(f"unlisted: {method} /api/no-such-thing (405)", method, "/api/no-such-thing", headers=public)
    await h.same("unlisted: PUT /api/sessions/{s}/messages (405, POST only)", "PUT", "/api/sessions/x/messages", headers=public, body=b"abc")
    await h.same("unlisted: POST /ws (405)", "POST", "/ws", headers=public)
    await h.same("unlisted: PATCH /api/logout, bad origin (403 before 405)", "PATCH", "/api/logout", headers=h.headers(origin="https://elsewhere.example.test"))

    auth = {"Authorization": f"Bearer {TOKEN}"}
    for method in ("GET", "HEAD", "POST", "PUT", "DELETE"):
        await h.same(f"unlisted: loopback {method} /nowhere (404)", method, "/nowhere", local=True, headers=auth)
    for method in ("PUT", "DELETE", "PATCH"):
        await h.same(f"unlisted: loopback {method} /groups (405, Allow)", method, "/groups", local=True, headers=auth)
    await h.same("unlisted: loopback POST /gateway (405)", "POST", "/gateway", local=True, headers=auth)
    # The token guard answers before any route is matched: on the flip's loopback listener that is Bun's own answer.
    refused = [await h.call(side, "PUT", "/nowhere", local=True, headers={"Authorization": "Bearer nope"}) for side in (h.a, h.b)]
    h.result("unlisted: loopback PUT /nowhere, bad token (401 before 404)", compare_http(*refused, native=True))

    # Socket handshakes aiohttp refuses, on the loopback /gateway (the public /ws ones are in cases_sessions.py).
    refusals = {
        "not a socket": {},
        "no Connection upgrade": {**UPGRADE, "Connection": "keep-alive"},
        "bad version": {**UPGRADE, "Sec-WebSocket-Version": "9"},
        "bad key": {**UPGRADE, "Sec-WebSocket-Key": "short"},
        "no key": {k: v for k, v in UPGRADE.items() if k != "Sec-WebSocket-Key"},
    }
    for name, extra in refusals.items():
        await h.same(f"unlisted: loopback /gateway {name} (400)", "GET", "/gateway?code=parity-code", local=True, headers={**auth, **extra})

    # Connection handling, on the wire: keep-alive stays open, `Connection: close` and HTTP/1.0 close after the answer.
    requests = {
        "keep-alive": b"HTTP/1.1\r\n",
        "Connection: close": b"HTTP/1.1\r\nConnection: close\r\n",
        "HTTP/1.0": b"HTTP/1.0\r\n",
    }
    for local, base, guard in ((False, "url", f"Origin: {ORIGIN}\r\n"), (True, "local", f"Authorization: Bearer {TOKEN}\r\n")):
        where = "loopback " if local else ""
        for method, path in (("PUT", "/api/me"), ("GET", "/nowhere"), ("HEAD", "/nowhere"), ("PUT", "/groups")):
            if not local and method in ("GET", "HEAD"):
                continue  # the public catch-all serves the app page
            for name, version in requests.items():
                if name == "HTTP/1.0":
                    KNOWN_DIFFERENCES[f"unlisted: {where}{method} {path} on the wire, {name}"] = (
                        "Bun.serve writes an HTTP/1.1 status line to an HTTP/1.0 request (the front does today too); status, headers, body and the close match")
                line, _, extra = version.partition(b"\r\n")
                request = f"{method} {path} ".encode() + line + f"\r\nHost: {HOST}\r\n{guard}Content-Length: 0\r\n".encode() + extra + b"\r\n"
                answers = [wire(await raw(getattr(side, base), request)) for side in (h.a, h.b)]
                diffs = [] if answers[0] == answers[1] else [f"python {answers[0]!r:.600} | front {answers[1]!r:.600}"]
                h.result(f"unlisted: {where}{method} {path} on the wire, {name}", diffs)
