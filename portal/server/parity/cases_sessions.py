"""The browser socket (/ws) and the routes that close it, through both listeners.

Forwarded on both sides until the chat core flips; with the flip's table (`parity/flip.ts`) the front
answers /ws itself, and every frame, close code and refusal must still match Python's.

Each case that ends a login uses its own: the same token is seeded into both databases, so the
harness's own login keeps working for the pieces that run after these.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import time

import aiohttp
from harness import CHAT, HOST, ORIGIN, Harness, normalized_headers

UPGRADE = {"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="}
MAX_MESSAGE = 1024 * 1024


def seed_passkey(h: Harness, credential: bytes):
    """A passkey of its own on both sides, so removing it leaves the ones other pieces use."""
    for side in (h.a, h.b):
        with sqlite3.connect(side.data / "portal.db") as db:
            db.execute("INSERT INTO credentials (id, cose_key, sign_count, label, created_at) VALUES (?, ?, 0, ?, ?)", (credential, b"unused", "ws", time.time()))


def seed_login(h: Harness, token: str, credential: bytes):
    """One more login for `credential` on both sides, under the same token."""
    now = time.time()
    for side in (h.a, h.b):
        with sqlite3.connect(side.data / "portal.db") as db:
            db.execute(
                "INSERT INTO logins (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
                (hashlib.sha256(token.encode()).hexdigest(), credential, now, now + 30 * 24 * 3600),
            )


def with_login(token, origin=ORIGIN):
    headers = {"Host": HOST, "Cookie": f"__Host-portal={token}"}
    if origin:
        headers["Origin"] = origin
    return headers


async def frames_until_close(ws, idle=1.0):
    """Data frames until the socket goes quiet or closes. The close code is read from the server's
    close frame, not `ws.close_code`: a server that drops the TCP connection right after its close
    frame can leave the client reporting 1006 on either side, depending on timing."""
    out = []
    while True:
        try:
            message = await asyncio.wait_for(ws.receive(), idle)
        except TimeoutError:
            return out
        if message.type == aiohttp.WSMsgType.CLOSE:
            out.append(("server close", message.data))
            return out
        if message.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING, aiohttp.WSMsgType.ERROR):
            return out
        out.append(("frame", message.type.name, message.data if len(message.data or "") < 4096 else f"<{len(message.data)} bytes>"))


def closed_with(frames, ws):
    """The server's close code when it sent one, else what the client saw."""
    sent = next((code for kind, code, *_ in reversed(frames) if kind == "server close"), None)
    return ("close", sent if sent is not None else ws.close_code)


async def socket_run(h: Harness, name, token, steps):
    """One socket per side under `token`: the handshake, its first frames, then each step's frames and the close."""
    runs = []
    for side in (h.a, h.b):
        ws = await h.http.ws_connect(side.url + "/ws", autoping=True, max_msg_size=0, headers=with_login(token))
        frames = [("handshake", ws._response.status, normalized_headers(ws._response.raw_headers, h.native("GET", "/ws")))]
        frames += await frames_until_close(ws)
        for step in steps:
            kind, value = step
            if kind == "text":
                await ws.send_str(value)
            elif kind == "bytes":
                await ws.send_bytes(value)
            elif kind == "http":
                status, raw, body = await h.call(side, *value[:2], **value[2])
                frames.append(("http", status, normalized_headers(raw, h.native(value[0], value[1])), body))
            frames += await frames_until_close(ws)
            if ws.closed:
                break
        if not ws.closed:
            await ws.close()
        frames.append(closed_with(frames, ws))
        runs.append(frames)
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(*runs, strict=False)) if x != y]
    if len(runs[0]) != len(runs[1]):
        diffs.append(f"frame count: python {len(runs[0])} | front {len(runs[1])}")
    h.result(f"/ws {name} ({len(runs[0])} frames)", diffs)


async def run(h: Harness):
    credential = h.key.credential_id
    spare = b"parity-ws-passkey"
    seed_passkey(h, spare)
    login = h.login

    # Refusals before the handshake.
    await h.same("/ws not a socket", "GET", "/ws", headers=h.headers(origin=ORIGIN))
    await h.same("/ws no Connection upgrade", "GET", "/ws", headers=h.headers(extra={**UPGRADE, "Connection": "keep-alive"}))
    await h.same("/ws bad version", "GET", "/ws", headers=h.headers(extra={**UPGRADE, "Sec-WebSocket-Version": "9"}))
    await h.same("/ws bad key", "GET", "/ws", headers=h.headers(extra={**UPGRADE, "Sec-WebSocket-Key": "short"}))
    await h.same("/ws no origin", "GET", "/ws", headers=h.headers(origin=None, extra=UPGRADE))
    await h.same("/ws moved portal origin", "GET", "/ws", headers=h.headers(origin=f"http://{HOST}", extra=UPGRADE))
    await h.same("/ws ended login", "GET", "/ws", headers={**with_login("never-a-login"), **UPGRADE})
    await h.same("/ws POST", "POST", "/ws", headers=h.headers(extra=UPGRADE))

    # What the app says it's looking at, and what it sends that the server skips.
    await socket_run(h, "watch, look and skipped frames", login, [
        ("text", json.dumps({"watch": CHAT})),
        ("text", json.dumps({"looking": True})),
        ("text", json.dumps({"looking": "yes"})),
        ("text", json.dumps({"watch": "bad id"})),
        ("text", json.dumps({"watch": None, "looking": False})),
        ("text", json.dumps({"watch": 12})),
        ("text", "not json"),
        ("text", "[1, 2]"),
        ("text", '"watch"'),
        ("bytes", b"\x00\x01"),
        ("text", json.dumps({"other": 1})),
    ])
    await socket_run(h, "a message one byte under the limit", login, [("text", json.dumps({"pad": "x" * (MAX_MESSAGE - 20)})), ("text", json.dumps({"watch": CHAT}))])
    await socket_run(h, "a message at the limit closes 1009", login, [("text", "x" * MAX_MESSAGE)])
    await socket_run(h, "a message over the limit closes 1009", login, [("text", "x" * (MAX_MESSAGE + 1))])

    # Signing out ends this login and closes its socket; another login's socket stays open.
    seed_login(h, "parity-ws-logout", credential)
    seed_login(h, "parity-ws-bystander", credential)
    await socket_run(h, "sign-out of another login leaves it open", "parity-ws-bystander", [
        ("http", ("POST", "/api/logout", {"headers": with_login("parity-ws-logout")})),
        ("text", json.dumps({"watch": CHAT})),
    ])
    seed_login(h, "parity-ws-logout-2", credential)
    await socket_run(h, "sign-out of its own login closes it 1008", "parity-ws-logout-2", [
        ("http", ("POST", "/api/logout", {"headers": with_login("parity-ws-logout-2")})),
        ("text", json.dumps({"watch": CHAT})),
    ])

    # Removing a passkey closes the sockets of every login it had.
    seed_login(h, "parity-ws-spare", spare)
    await socket_run(h, "passkey removal closes its logins' sockets 1008", "parity-ws-spare", [
        ("http", ("POST", f"/api/passkeys/{base64url(spare)}/remove", {"headers": h.headers()})),
        ("text", json.dumps({"watch": CHAT})),
    ])
    await h.same("/ws after its passkey was removed", "GET", "/ws", headers={**with_login("parity-ws-spare"), **UPGRADE})

    # A login ended in the database alone (expired elsewhere) closes on the socket's next message.
    seed_login(h, "parity-ws-expired", credential)

    async def expire(side):
        with sqlite3.connect(side.data / "portal.db") as db:
            db.execute("UPDATE logins SET expires_at=0 WHERE token_hash=?", (hashlib.sha256(b"parity-ws-expired").hexdigest(),))
        return 200, [], b""

    runs = []
    for side in (h.a, h.b):
        ws = await h.http.ws_connect(side.url + "/ws", autoping=True, max_msg_size=0, headers=with_login("parity-ws-expired"))
        frames = await frames_until_close(ws)
        await expire(side)
        await ws.send_str(json.dumps({"watch": CHAT}))
        frames += await frames_until_close(ws)
        if not ws.closed:
            await ws.close()
        frames.append(closed_with(frames, ws))
        runs.append(frames)
    h.result(f"/ws login expired while open closes 1008 ({len(runs[0])} frames)", [] if runs[0] == runs[1] else [f"python {runs[0]!r:.400} | front {runs[1]!r:.400}"])

    # Signing out without a socket still answers the same.
    await h.same("POST /api/logout no cookie", "POST", "/api/logout", headers=h.headers(cookie=False))


def base64url(raw: bytes) -> str:
    import base64

    return base64.urlsafe_b64encode(raw).decode().rstrip("=")
