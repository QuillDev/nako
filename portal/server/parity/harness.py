"""Sends the same requests to the Python portal server and to the Bun front, and compares answers.

Run from `portal/`:
    bun server/parity/flip.ts /tmp/parity-routes.json
    .venv/bin/python -I server/parity/harness.py --routes /tmp/parity-routes.json --alone --record server/parity/requests.expected.jsonl.gz
    .venv/bin/python -I server/parity/harness.py --routes /tmp/parity-routes.json --alone --replay server/parity/requests.expected.jsonl.gz

An all-native live run without either flag also checks the committed Python observations.

Two Python servers start on free loopback ports against identical copies of one seeded
`portal.db` (A: reached directly; B: reached only through `front-main.ts`). Each gets the same fake
agent, dialled in on its loopback listener (for B, through the front's loopback listener). Every
check runs on A, then on B, and must match: status, body bytes and headers for HTTP, the handshake
and the data frame sequence for sockets, and the link frames each fake agent saw. A value may
differ only through NORMALIZE below. Exits 1 when anything else differs.

`--routes` hands the front another route table, so a native route is checked before it's flipped.
`--alone` runs the front with `"front": "alone"`: it forwards nothing to its Python, so every answer is Bun's own.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextvars
import copy
import gzip
import hashlib
import importlib.util
import json
import os
import re
import shutil
import socket
import sqlite3
import sys
import subprocess
from contextlib import ExitStack
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import aiohttp

HERE = Path(__file__).resolve().parent
PORTAL = HERE.parents[1]
sys.path.insert(0, str(HERE))

from recording import Recording, frame_diffs, writer  # noqa: E402

from fake_gateway import Authenticator, Backend, FakeGateway, HubOverLink, cbor  # noqa: E402
from cryptography.hazmat.primitives import hashes, serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa  # noqa: E402
import gateway_client as link_module  # noqa: E402
from gateway_client import GatewayClient  # noqa: E402
from seed_store import Store  # noqa: E402

ORIGIN = "https://portal.example.test"
HOST = "portal.example.test"
CODE = "parity-code"
TOKEN = "parity-local-token"
CHAT = "20261024_020202_aaaaaa"
BIG = "20261024_020202_bbbbbb"
MAX_FILE = 25 * 1024 * 1024
# Passkeys whose stored public key is something sign-in must refuse (or, for tiny-rsa, can't verify against).
STORED_KEYS = {
    "unsupported key type": cbor({1: 1, 3: -8, -1: 6, -2: b"x" * 32}),
    "short EC2 x": cbor({1: 2, 3: -7, -1: 1, -2: b"x" * 31, -3: b"y" * 32}),
    "EC2 point off the curve": cbor({1: 2, 3: -7, -1: 1, -2: b"\x01" * 32, -3: b"\x02" * 32}),
    "RSA n not bytes": cbor({1: 3, 3: -257, -1: 5, -2: b"\x03"}),
    "RSA n under 3": cbor({1: 3, 3: -257, -1: b"\x02", -2: b"\x03"}),
    "RSA e not under n": cbor({1: 3, 3: -257, -1: b"\x05", -2: b"\x07"}),
    "RSA even e": cbor({1: 3, 3: -257, -1: b"\xff" * 32, -2: b"\x04"}),
    "tiny-rsa": cbor({1: 3, 3: -257, -1: b"\x0f", -2: b"\x03"}),
    "trailing bytes": cbor({1: 2}) + b"\x00",
    "truncated map": b"\xa5\x01",
    "not a map": cbor([1, 2]),
    "nested too deep": b"\x81" * 40 + b"\x01",
    "indefinite length": b"\xbf\xff",
    "bad length size": b"\xbc",
    "truncated length": b"\xb9\x00",
    "truncated string": b"\x58\x10ab",
    "invalid UTF-8 text": b"\x61\xff",
    "unhashable key": b"\xa1\x80\x01",
    "CBOR tag": b"\xc0",
    "unsupported simple": b"\xfc",
    "truncated float": b"\xfb\x00",
    "empty": b"",
}
# A call to the agent that hasn't answered in this many seconds fails, on both servers (180 in production).
CALL_TIMEOUT = 10
# The frames list of the side whose fake agent dialled (read when a link opens, so a redial keeps recording).
FRAMES = contextvars.ContextVar("frames")
WORK_ROOT = contextvars.ContextVar("work_root")
# A made-up Android signing certificate, so passkeys from the app's origin are accepted too.
ANDROID_CERT = ":".join(f"{i:02X}" for i in range(32))


@dataclass(frozen=True)
class Normalize:
    where: str  # "header": a response header; "body": raw response bytes; "link": an agent link frame
    name: str  # the header name, or the JSON key whose string value is replaced
    reason: str
    native_only: bool = False  # applies only to answers from routes the front serves natively


# The only values allowed to differ between the two servers. Each is fresh per run by design.
NORMALIZE = (
    Normalize("header", "date", "the clock at answer time"),
    Normalize("header", "set-cookie", "a sign-in sets a fresh random login token"),
    Normalize("header", "sec-websocket-accept", "derived from the client's random handshake key"),
    Normalize("header", "connection", "per hop, and its tokens are case-insensitive: Bun writes 'Upgrade' on a 101, aiohttp 'upgrade'"),
    Normalize("body", "challenge_id", "a random id per passkey ceremony"),
    Normalize("body", "challenge", "a random WebAuthn challenge per ceremony"),
    Normalize("link", "id", "a random id per call over the agent link"),
    Normalize("header", "server", "names the server software; the Bun front doesn't claim to be Python's aiohttp", native_only=True),
    Normalize("header", "content-length", "on a HEAD answer only, 'Content-Length: 0' equals no Content-Length: Bun always writes one, aiohttp doesn't on an empty answer", native_only=True),
)
# Cases allowed to differ, by name, each with its reason. One prints KNOWN with both answers and
# doesn't fail the run; cases_static.py checks that neither side served a file from outside the web root.
_CLEANED = "Bun.serve cleans .. and backslashes out of the path before any handler runs; neither side reaches outside the web root"
KNOWN_DIFFERENCES = {
    f"{method} {case}": _CLEANED
    for method in ("GET", "HEAD")
    for case in (
        "traversal: .. out and back in",
        "traversal: .. after a file name with a dot",
        "traversal: .. after a folder with a dot",
        "traversal: raw backslashes",
        "traversal: raw backslashes, no dot",
        "desktop: ..",
        "desktop: encoded ..",
    )
}
LIVE_ONLY = {
    "voice python saves a newly created provider as active": "checks Python's generated provider ID against its own readback",
}
COOKIE = re.compile(r"^((?:__Host-)?portal)=[^;]*")


def normalized_headers(raw, native=False):
    out = {}
    for name, value in raw:
        name, value = name.decode("latin-1").lower(), value.decode("latin-1")
        # Content-Length is only ever compared away in compare_http (a HEAD answer's 0), never replaced here.
        rule = next((n for n in NORMALIZE if n.where == "header" and n.name == name and n.name != "content-length" and (native or not n.native_only)), None)
        if rule is not None and rule.name == "server":
            continue
        if rule is not None:
            value = COOKIE.sub(r"\1=<token>", value) if name == "set-cookie" else value.lower() if name == "connection" else "<normalized>"
        out.setdefault(name, []).append(value)
    return out


def normalized_body(body: bytes):
    for rule in NORMALIZE:
        if rule.where == "body":
            body = re.sub(rb'("' + rule.name.encode() + rb'":\s*)"[^"]*"', rb'\1"<normalized>"', body)
    return fixture_path(body)


def fixture_path(value):
    """Keep the relative name of synthetic files, not the temporary directory."""
    root = str(WORK_ROOT.get())
    if isinstance(value, bytes):
        return value.replace(root.encode() + b"/", b"<work>/")
    if isinstance(value, str):
        return value.replace(root + "/", "<work>/")
    if isinstance(value, (list, tuple)):
        return type(value)(fixture_path(item) for item in value)
    if isinstance(value, dict):
        return {key: fixture_path(item) for key, item in value.items()}
    return value


def normalized_link(frame: str):
    data = json.loads(frame)
    for rule in NORMALIZE:
        if rule.where == "link" and rule.name in data:
            data[rule.name] = "<normalized>"
    return fixture_path(data)


def free_pair():
    """Two free loopback ports in a row: a portal listens on port and port+1."""
    while True:
        with socket.socket() as first:
            first.bind(("127.0.0.1", 0))
            port = first.getsockname()[1]
            if port >= 65535:
                continue
            with socket.socket() as second:
                try:
                    second.bind(("127.0.0.1", port + 1))
                except OSError:
                    continue
            return port


class StreamingGateway(FakeGateway):
    """The fake agent, answering a message the way a streamed reply arrives: growing edits, then the end."""

    async def _turn(self, chat, sid):
        await self.hub.turn_started(chat)
        for end in (5, 11, len(self.reply)):
            await self.hub.outgoing(chat, "reply-1", self.reply[:end])
        self._row(sid, "assistant", self.reply)
        await self.hub.turn_finished(chat, "success")

    # The optional reads (turn timing, votes, agent errors), echoing their arguments so an answer shows what was asked.
    # `keeps_timings = False` is a Nako that records none: it refuses with a ValueError.
    keeps_timings = True

    def turn_timings(self, session, before):
        if not self.keeps_timings:
            raise ValueError("no turn timing here")
        return [{"turn": 7, "session": session, "before": before, "total_ms": 1200.5}]

    def turn_timeline(self, turn):
        if not self.keeps_timings:
            raise ValueError("no turn timing here")
        return None if turn == 404 else {"turn": turn, "steps": [{"name": "model", "ms": 900}]}

    def votes(self, platform, vote, before):
        return {"karma": 1, "rows": [{"platform": platform, "vote": vote, "before": before}]}

    def agent_errors(self, before=None, include_shell=True):
        return [{"before": before, "shell": include_shell}]


class TroubledGateway(StreamingGateway):
    """The fake agent, plus what a secret read can run into: `trouble[name]` is ("value", message),
    ("other", message) or ("slow", seconds) before answering."""

    def secret(self, name):
        kind, detail = getattr(self, "trouble", {}).get(name, (None, None))
        if kind == "value":
            raise ValueError(detail)
        if kind == "other":
            raise RuntimeError(detail)
        if kind == "slow":
            time.sleep(detail)
        return super().secret(name)


class RecordingPeer(link_module.Peer):
    """The agent's end of the link, keeping every frame it sends and receives."""

    def __init__(self, ws, methods, authorize=None):
        self.frames = FRAMES.get()
        super().__init__(_Recorded(ws, self), methods, authorize)


class _Recorded:
    def __init__(self, ws, peer):
        self._ws, self._peer = ws, peer

    def __getattr__(self, name):
        return getattr(self._ws, name)

    async def send_str(self, data):
        self._peer.frames.append(("sent", normalized_link(data)))
        await self._ws.send_str(data)

    def __aiter__(self):
        return self._messages()

    async def _messages(self):
        async for message in self._ws:
            if message.type == aiohttp.WSMsgType.TEXT:
                self._peer.frames.append(("received", normalized_link(message.data)))
            yield message


class Side:
    """One Python server, its fake agent, and the address requests go to."""

    def __init__(self, name, data, fake, root):
        self.name, self.data, self.fake, self.root = name, data, fake, root
        self.procs = []
        self.frames = []
        # Each process writes its log here; a failed run keeps them with PARITY_KEEP=1.
        self.logs = [(root / "python.log").open("wb"), (root / "bun.log").open("wb")]

    async def start(self, python_port, routes, alone=False, replay=False):
        env = {"HOME": str(self.root / "home"), "XDG_DATA_HOME": str(self.root / "xdg"), "LANG": "C.UTF-8", "PATH": str(self.root / "bin")}
        for key in ("HOME", "XDG_DATA_HOME", "PATH"):
            Path(env[key]).mkdir(parents=True, exist_ok=True)
        config = self.root / "server.json"
        self.clock = self.root / "clock-offset"
        self.clock.write_text("0")
        env["PORTAL_PARITY_CLOCK_FILE"] = str(self.clock)
        env["PORTAL_PARITY_CALL_TIMEOUT"] = str(CALL_TIMEOUT)
        config.write_text(json.dumps({"data": str(self.data), "origin": ORIGIN, "contact": "mailto:owner@example.test", "port": python_port, "code": CODE, "home": env["HOME"], "android_cert_sha256": ANDROID_CERT, "android_release_dir": str(self.root / "android"), "desktop_release_dir": str(self.root / "desktop"), "environments_command": str(self.root.parent / "fakes" / "envs.sh"), "environments_stop_command": str(self.root.parent / "fakes" / "envs-stop.sh"), "web_root": str(self.root.parent / "web"), **({"front": "alone"} if alone else {})}))
        if not replay:
            self.procs.append(await asyncio.create_subprocess_exec(
                str(PORTAL / ".venv" / "bin" / "python"), str(HERE / "python_clock.py"), str(config),
                env=env, stdout=asyncio.subprocess.DEVNULL, stderr=self.logs[0],
            ))
            await reachable(python_port)
            await reachable(python_port + 1)
        port = python_port
        if routes is not None:
            port = python_port if replay else free_pair()
            front = await asyncio.create_subprocess_exec(
                shutil.which("bun"), str(PORTAL / "server" / "front-main.ts"), str(config), str(port), str(python_port), str(routes),
                # The front needs the real PATH for its own tools; PORTAL_PARITY_PATH keeps Python's for what both look up.
                env={**env, "PATH": f"{env['PATH']}:{os.environ['PATH']}", "PORTAL_PARITY_PATH": env["PATH"]}, stdout=asyncio.subprocess.PIPE, stderr=self.logs[1],
            )
            self.procs.append(front)
            if not await asyncio.wait_for(front.stdout.readline(), 10):
                raise RuntimeError(f"Bun exited during startup; see {self.logs[1].name}")
        self.url = f"http://127.0.0.1:{port}"
        self.local = f"http://127.0.0.1:{port + 1}"

    async def dial(self, http):
        """The fake agent dials the loopback listener, as the real gateway does."""
        self.agents = http
        self.client = client = GatewayClient(self.local + link_module.GATEWAY_PATH, TOKEN, CODE, Backend(self.fake))
        self.fake.hub = HubOverLink(client)
        FRAMES.set(self.frames)
        self.task = asyncio.get_running_loop().create_task(client.run(http))
        await asyncio.wait_for(client.connected_event.wait(), 10)
        await asyncio.sleep(0.3)

    async def hang_up(self):
        """The fake agent goes away and stays away until it dials again."""
        self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
        self.task = None
        await asyncio.sleep(0.5)

    async def stop(self):
        if getattr(self, "task", None) is not None:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        for proc in self.procs:
            if proc.returncode is None:
                proc.terminate()
            await proc.wait()
        for log in self.logs:
            log.close()


async def reachable(port):
    for _ in range(200):
        try:
            _, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.close()
            return
        except OSError:
            await asyncio.sleep(0.05)
    raise RuntimeError(f"nothing listens on {port}")


def seed(root):
    """One portal.db with a passkey and a login, one fake agent with chats, and the files they point at."""
    data = root / "seed"
    data.mkdir()
    subprocess.run(["bun", str(HERE / "seed.ts"), str(data / "portal.db")], check=True)
    store = Store(data / "portal.db")
    key = Authenticator(rp_id=HOST, origin=ORIGIN)
    numbers = key.key.public_key().public_numbers()
    cose = cbor({1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")})
    store.add_credential(key.credential_id, cose, 0, "phone")
    spare = Authenticator(rp_id=HOST, origin=ORIGIN)
    spare.credential_id = b"spare-passkey"
    numbers = spare.key.public_key().public_numbers()
    store.add_credential(spare.credential_id, cbor({1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")}), 0, "spare")
    key.spare = spare
    key.rsa = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    numbers = key.rsa.public_key().public_numbers()
    store.add_credential(b"rsa-passkey", cbor({1: 3, 3: -257, -1: numbers.n.to_bytes(256, "big"), -2: numbers.e.to_bytes(3, "big")}), 0, "rsa")
    key.loose = Authenticator(rp_id=HOST, origin=ORIGIN)
    numbers = key.loose.key.public_key().public_numbers()
    x, y = numbers.x.to_bytes(32, "big"), numbers.y.to_bytes(32, "big")
    # alg -7 as a CBOR half float and crv as true: Python's dict compares them equal to -7 and 1.
    loose = bytes([0xA5]) + cbor(1) + cbor(2) + cbor(3) + b"\xf9\xc7\x00" + cbor(-1) + b"\xf5" + cbor(-2) + cbor(x) + cbor(-3) + cbor(y)
    store.add_credential(b"loose-passkey", loose, 0, "loose")
    for name, cose in STORED_KEYS.items():
        store.add_credential(name.encode(), cose, 0, name)
    login = store.start_login(key.credential_id)
    store.db.close()
    # A fixed, synthetic push key keeps /api/push/key comparable across runs.
    (data / "vapid.pem").write_bytes(ec.derive_private_key(4242, ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
    ))
    (data / "local-token").write_text(TOKEN)
    # One made-up web app both servers serve (python_clock.py points Python at it); cases_static.py adds files.
    (root / "web").mkdir()
    index = root / "web" / "index.html"
    index.write_bytes(b"<!doctype html><title>made-up app</title>\n")
    files = root / "files"
    files.mkdir()
    report = files / "report.pdf"
    report.write_bytes(b"%PDF-1.4\n" + bytes(range(256)) * 512)
    for path in (index, report):
        os.utime(path, ns=(1_700_000_000_123_456_789,) * 2)
    fake = TroubledGateway()
    fake.image_dir = files
    fake.add_session(CHAT, "parity chat", messages=[("user", "hello"), ("assistant", f"here it is MEDIA:{report}")], last_active=1_700_000_000)
    # A transcript bigger than any one frame the server sends the agent, so the agent's answer is a big frame.
    fake.add_session(BIG, "big chat", messages=[("user", "big"), ("assistant", "x" * (30 * 1024 * 1024))], last_active=1_700_000_001)
    for session in fake.sessions.values():
        session["started_at"] = 1_700_000_000
    return data, fake, key, login, report


class Harness:
    def __init__(self, a, b, http, key, login, report, routes, alone=False, recording=None):
        self.b, self.http = b, http
        self.sides = (b,) if a is None else (a, b)
        self.recording = recording or Recording()
        self.replay = self.recording.replay
        self.live_only = 0
        # With "front": "alone" the front forwards nothing: every answer is its own.
        self.alone = alone
        self.routes = routes
        self.key, self.login, self.report = key, login, report
        self.failed = []

    def python_only(self, name):
        if not self.replay:
            return False
        self.recording.finish(name)
        self.live_only += 1
        print(f"LIVE-ONLY {name} ({LIVE_ONLY[name]})")
        return True

    def result(self, name, diffs, *, count=None):
        drift = self.recording.finish(name)
        label = name if count is None else f"{name} ({count} frames)"
        known = bool(diffs) and name in KNOWN_DIFFERENCES and not drift
        diffs = [*diffs, *drift]
        print(("KNOWN " if known else "FAIL " if diffs else "PASS ") + label + (f" ({KNOWN_DIFFERENCES[name]})" if known else ""))
        for diff in diffs:
            print("     " + diff)
        if diffs and not known:
            self.failed.append(name)

    def http_result(self, name, answers, *, native=False, method=None, frames=None):
        self.recording.begin(name)
        diffs = self.http_diffs(answers, native=native, method=method)
        if frames is not None:
            diffs += self.observation_diffs("agent link", frames)
        self.result(name, diffs)

    def http_diffs(self, answers, *, native=False, method=None):
        answers = [normalize_http(answer, native, method) for answer in answers]
        return compare_http(*self.recording.baseline("http", answers))

    def observation_diffs(self, kind, values):
        return frame_diffs(*self.recording.baseline(kind, values))

    def frames_result(self, name, values, *, kind="agent link", show_count=True):
        self.recording.begin(name)
        a, b = self.recording.baseline(kind, [fixture_path(value) for value in values])
        self.result(name, frame_diffs(a, b), count=len(a) if show_count else None)

    def headers(self, cookie=True, origin=ORIGIN, extra=None):
        headers = {"Host": HOST, **(extra or {})}
        if origin:
            headers["Origin"] = origin
        if cookie:
            headers["Cookie"] = f"__Host-portal={self.login}"
        return headers

    async def call(self, side, method, path, *, local=False, body=None, **options):
        base = side.local if local else side.url
        data = body() if callable(body) else body
        async with self.http.request(method, base + path, data=data, **options) as response:
            return response.status, response.raw_headers, await response.read()

    def native(self, method, path, local=False):
        """True when the front answers this request itself (the first matching route, as in front.ts)."""
        if self.alone:
            return True
        listener = "local" if local else "public"
        path = path.split("?", 1)[0]
        route = next((r for r in self.routes if r["listener"] == listener and r["method"] == method and re.fullmatch(r["pattern"].replace("(?<", "(?P<"), path)), None)
        return route is not None and route["mode"] == "native"

    async def same(self, name, method, path, *, local=False, body=None, **options):
        """One request to each server; the answers must match."""
        answers = [await self.call(side, method, path, local=local, body=body, **options) for side in self.sides]
        self.http_result(name, answers, native=self.native(method, path, local), method=method)
        return answers

    def compare_group(self, name, observations, diffs=()):
        """A multi-step case can compare several HTTP answers before printing one result."""
        self.recording.begin(name)
        for answers, options in observations:
            diffs = [*diffs, *self.http_diffs(answers, **options)]
        self.result(name, diffs)

    async def same_socket(self, name, path, *, send, after=None, **options):
        """One socket to each server: the handshake, then every data frame until it goes quiet."""
        runs = []
        for side in self.sides:
            ws = await self.http.ws_connect(side.url + path, autoping=True, max_msg_size=0, **options)
            frames = [("handshake", ws._response.status, normalized_headers(ws._response.raw_headers, self.native("GET", path)))]
            frames += await quiet(ws)
            for frame in send:
                await ws.send_str(json.dumps(frame))
            if after is not None:
                frames.append(("http", *(await after(side))))
            frames += await quiet(ws)
            await ws.close()
            frames.append(("close", ws.close_code))
            runs.append(frames)
        self.frames_result(name, runs, kind="websocket")


def normalize_http(answer, native=False, method=None):
    status, raw, body = answer[:3]
    headers = normalized_headers(raw, native)
    if native and method == "HEAD" and headers.get("content-length") == ["0"]:
        del headers["content-length"]
    return status, headers, normalized_body(body)


def compare_http(a, b):
    diffs = []
    if a[0] != b[0]:
        diffs.append(f"status: python {a[0]} | front {b[0]}")
    ha, hb = a[1], b[1]
    for name in sorted(set(ha) | set(hb)):
        if ha.get(name) != hb.get(name):
            diffs.append(f"header {name}: python {ha.get(name)} | front {hb.get(name)}")
    ba, bb = a[2], b[2]
    if ba != bb:
        diffs.append(f"body ({len(ba)} | {len(bb)} bytes): python {ba[:200]!r} | front {bb[:200]!r}")
    return diffs


async def quiet(ws, idle=1.0):
    frames = []
    while True:
        try:
            message = await asyncio.wait_for(ws.receive(), idle)
        except TimeoutError:
            return frames
        if message.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING):
            return frames
        frames.append(("frame", message.type.name, message.data if len(message.data or "") < 4096 else f"<{len(message.data)} bytes>"))


async def forwarded(h: Harness):
    """A forwarded sample of every transport."""
    await h.same("GET / (the app page)", "GET", "/", headers=h.headers(cookie=False, origin=None))
    await h.same("GET /api/me signed out", "GET", "/api/me", headers=h.headers(cookie=False, origin=None))
    await h.same("JSON GET /api/sessions", "GET", "/api/sessions", headers=h.headers(origin=None))
    await h.same("401 GET /api/sessions signed out", "GET", "/api/sessions", headers=h.headers(cookie=False, origin=None))
    await h.same("JSON POST /api/sessions/{s}/title", "POST", f"/api/sessions/{CHAT}/title", headers=h.headers(), json={"title": "renamed"})
    await h.same("403 bad origin POST /api/sessions/{s}/title", "POST", f"/api/sessions/{CHAT}/title", headers=h.headers(origin="https://elsewhere.example.test"), json={"title": "x"})
    await h.same("403 moved portal (same host, other scheme)", "POST", f"/api/sessions/{CHAT}/title", headers=h.headers(origin=f"http://{HOST}"), json={"title": "x"})
    await h.same("download GET /api/file", "GET", f"/api/file?session={CHAT}&path={h.report}&download=1", headers=h.headers(origin=None))
    await h.same("inline GET /api/file", "GET", f"/api/file?session={CHAT}&path={h.report}", headers=h.headers(origin=None))
    await h.same("big agent answer GET /api/sessions/{big}", "GET", f"/api/sessions/{BIG}", headers=h.headers(origin=None))
    await h.same("401 /ws signed out", "GET", "/ws", headers=h.headers(cookie=False, extra={"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="}))
    await h.same("403 /ws bad origin", "GET", "/ws", headers=h.headers(origin="https://elsewhere.example.test", extra={"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="}))

    upload = bytes(range(256)) * ((MAX_FILE - 4096) // 256)

    def form():
        data = aiohttp.FormData()
        data.add_field("text", "see attached")
        data.add_field("file", upload, filename="big.bin", content_type="application/octet-stream")
        return data

    async def send(side):
        status, raw, body = await h.call(side, "POST", f"/api/sessions/{CHAT}/messages", headers=h.headers(), body=form)
        return status, normalized_headers(raw, h.native("POST", f"/api/sessions/{CHAT}/messages")), body

    await h.same_socket(f"/ws with a {len(upload) // 1024} KiB upload and a streamed reply", "/ws", headers=h.headers(), send=[{"watch": CHAT}], after=send)

    def too_big():
        data = aiohttp.FormData()
        data.add_field("file", b"\0" * (MAX_FILE + 1), filename="too-big.bin", content_type="application/octet-stream")
        return data

    await h.same("400 upload over 25 MiB", "POST", f"/api/sessions/{CHAT}/messages", headers=h.headers(), body=too_big)
    auth = {"Authorization": f"Bearer {TOKEN}"}
    await h.same("loopback 401 bad token GET /groups", "GET", "/groups", local=True, headers={"Authorization": "Bearer wrong"})
    await h.same("loopback JSON GET /groups", "GET", "/groups", local=True, headers=auth)
    await h.same("loopback JSON GET /sessions/{s}", "GET", f"/sessions/{CHAT}", local=True, headers=auth)
    # The front's loopback listener carried B's whole agent link; the agents must have seen the same frames.
    runs = [side.frames for side in h.sides]
    h.frames_result("agent link /gateway frames", runs)


async def login(h: Harness):
    """POST /api/login/options and /api/login/finish, the routes login.ts serves natively."""
    options = await h.same("POST /api/login/options", "POST", "/api/login/options", headers=h.headers(cookie=False))
    await h.same("403 bad origin POST /api/login/options", "POST", "/api/login/options", headers=h.headers(cookie=False, origin="https://elsewhere.example.test"))
    finished = []
    for side, (_, _, body) in zip(h.sides, options, strict=True):
        ceremony = json.loads(body)
        payload = {"challenge_id": ceremony["challenge_id"], "credential": h.key.get(ceremony, count=1)}
        finished.append((payload, await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json=payload)))
    h.http_result("POST /api/login/finish signs in", [answer for _, answer in finished], native=h.native("POST", "/api/login/finish"))
    replays = [await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json=payload) for side, (payload, _) in zip(h.sides, finished, strict=True)]
    h.http_result("400 POST /api/login/finish replayed", replays, native=h.native("POST", "/api/login/finish"))
    await h.same("400 POST /api/login/finish unknown challenge", "POST", "/api/login/finish", headers=h.headers(cookie=False), json={"challenge_id": "gone", "credential": finished[-1][0]["credential"]})
    await h.same("400 POST /api/login/finish not JSON", "POST", "/api/login/finish", headers=h.headers(cookie=False), body=b"{")
    await h.same("400 POST /api/login/finish empty object", "POST", "/api/login/finish", headers=h.headers(cookie=False), json={})
    unknown = [await h.call(side, "POST", "/api/login/options", headers=h.headers(cookie=False)) for side in h.sides]
    stranger = Authenticator(rp_id=HOST, origin=ORIGIN)
    strangers = [await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json={"challenge_id": json.loads(o[2])["challenge_id"], "credential": stranger.get(json.loads(o[2]))}) for side, o in zip(h.sides, unknown, strict=True)]
    h.http_result("403 POST /api/login/finish unregistered passkey", strangers, native=h.native("POST", "/api/login/finish"))
    await login_edges(h)


async def ceremony_pair(h, sign, *, before=None):
    """Options on each side, then finish with what sign(ceremony) returns as the body; the answers must match."""
    answers = []
    for side in h.sides:
        status, _, body = await h.call(side, "POST", "/api/login/options", headers=h.headers(cookie=False))
        assert status == 200, body
        ceremony = json.loads(body)
        if before is not None:
            before(side)
        payload = sign(ceremony)
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        answers.append(await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False, extra={"Content-Type": "application/json"}), body=data))
    return answers


async def login_edges(h: Harness):
    """What a sign-in can meet besides the plain path: the app's origin, clones, odd bodies and odd headers."""
    finish = {"challenge_id": "x", "credential": {}}

    def signed(key, count=None, origin=None, **change):
        def sign(ceremony):
            old = key.origin
            key.origin = origin or old
            try:
                credential = key.get(ceremony, count=count)
            finally:
                key.origin = old
            return {"challenge_id": ceremony["challenge_id"], "credential": {**credential, **change}}
        return sign

    android = "android:apk-key-hash:" + base64.urlsafe_b64encode(bytes(range(32))).rstrip(b"=").decode()
    h.http_result("POST /api/login/finish from the Android app's origin", await ceremony_pair(h, signed(h.key, count=10, origin=android)), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish from another app's origin", await ceremony_pair(h, signed(h.key, count=11, origin="android:apk-key-hash:b3RoZXI")), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish signature counter went backwards", await ceremony_pair(h, signed(h.key, count=5)), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish counter unchanged", await ceremony_pair(h, signed(h.key, count=10)), native=h.native("POST", "/api/login/finish"))

    def remove_spare(side):
        with sqlite3.connect(side.data / "portal.db") as db:
            db.execute("DELETE FROM credentials WHERE id=?", (h.key.spare.credential_id,))
    h.http_result("403 POST /api/login/finish passkey removed mid-ceremony", await ceremony_pair(h, signed(h.key.spare, count=1), before=remove_spare), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish signature from another key", await ceremony_pair(h, signed(h.key, count=20, signature=signed(Authenticator(rp_id=HOST, origin=ORIGIN), count=1)({"publicKey": {"challenge": "AA"}, "challenge_id": ""})["credential"]["signature"])), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish malformed base64url", await ceremony_pair(h, signed(h.key, count=21, authenticatorData="abcde")), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish base64url with stray characters", await ceremony_pair(h, signed(h.key, count=22, clientDataJSON="!!" + "e30")), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish non-ASCII base64url", await ceremony_pair(h, signed(h.key, count=23, signature="AAAA\u00e9")), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish short authenticator data", await ceremony_pair(h, signed(h.key, count=24, authenticatorData="AAAA")), native=h.native("POST", "/api/login/finish"))
    h.http_result("500 POST /api/login/finish client data that isn't an object", await ceremony_pair(h, signed(h.key, count=25, clientDataJSON="WzFd")), native=h.native("POST", "/api/login/finish"))
    h.http_result("400 POST /api/login/finish client data that isn't JSON", await ceremony_pair(h, signed(h.key, count=26, clientDataJSON="eyJh")), native=h.native("POST", "/api/login/finish"))

    # 4,096 sign-ins started and left: Python keeps every one (no cap), so the first still finishes.
    first = []
    for side in h.sides:
        _, _, body = await h.call(side, "POST", "/api/login/options", headers=h.headers(cookie=False))
        first.append(json.loads(body))
        await asyncio.gather(*(h.call(side, "POST", "/api/login/options", headers=h.headers(cookie=False)) for _ in range(4100)))
    late = []
    for side, ceremony in zip(h.sides, first, strict=True):
        payload = signed(h.key, count=40)(ceremony)
        late.append(await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json=payload))
    h.http_result("POST /api/login/finish after 4,100 pending sign-ins", late, native=True)

    over = b'{"challenge_id": "' + b"x" * (60 * 1024 * 1024) + b'"}'
    await h.same("413 POST /api/login/finish body over 60 MiB", "POST", "/api/login/finish", headers=h.headers(cookie=False), body=over)
    await h.same("POST /api/login/options ignores a body over 60 MiB", "POST", "/api/login/options", headers=h.headers(cookie=False), body=over)
    bodies = {
        "text/plain content type": (b'{"challenge_id": "gone"}', {"Content-Type": "text/plain"}),
        "form content type": (b"challenge_id=gone", {"Content-Type": "application/x-www-form-urlencoded"}),
        "latin-1 charset": (b'{"challenge_id": "\xe9"}', {"Content-Type": "application/json; charset=latin-1"}),
        "ASCII charset, non-ASCII byte": (b'{"\xc3\xa9": 1}', {"Content-Type": "application/json; charset=US-ASCII"}),
        "invalid UTF-8": (b'{"\xff": 1}', {}),
        "UTF-8 BOM": (b"\xef\xbb\xbf{}", {}),
        "unknown charset": (b"{}", {"Content-Type": "application/json; charset=klingon"}),
        "empty body": (b"", {}),
        "JSON list": (b"[]", {}),
        "JSON list, browser asking for HTML": (b"[]", {"Accept": "text/html"}),
        "credential that is a list": (b'{"challenge_id": "x", "credential": [1]}', {}),
        "number challenge id": (b'{"challenge_id": 5}', {}),
        "unicode and emoji challenge id": ('{"challenge_id": "h\\u00e9llo \\u2603 \\ud83d\\ude00 \u00e9 \U0001f600"}'.encode(), {}),
        "trailing comma": (b'{"a": 1,}', {}),
        "control character in a string": (b'{"a": "\x01"}', {}),
        "bad escape": (b'{"a": "\\x"}', {}),
        "extra data": (b"{} {}", {}),
        "NaN": (b'{"challenge_id": NaN}', {}),
        "integer over 4300 digits": (b"1" * 4301, {}),
        "JSON nested 30,000 deep": (b'{"a": ' + b"[" * 30000 + b"]" * 30000 + b"}", {}),
        "JSON object nested 200,000 deep": (b'{"a": ' * 200000 + b"1" + b"}" * 200000, {}),
        "multi-line error position": (b'{\n  "a": 1\n  "b": 2\n}', {}),
        "non-ASCII before the error": ('{"\u00e9\U0001f600": tru}'.encode(), {}),
        "gzip body": (gzip.compress(b'{"challenge_id": "gone"}'), {"Content-Encoding": "gzip"}),
        "broken gzip body": (b"not gzip", {"Content-Encoding": "gzip"}),
        "brotli body": (b"xx", {"Content-Encoding": "br"}),
    }
    for name, (data, extra) in bodies.items():
        await h.same(f"POST /api/login/finish with {name}", "POST", "/api/login/finish", headers=h.headers(cookie=False, extra=extra), body=data)
    origins = {
        "no Origin": None,
        "upper-case Origin on the same host": "HTTPS://PORTAL.example.test",
        "same host with an explicit default port": "https://portal.example.test:443",
        "same host with a path": "https://portal.example.test/x",
        "same host with a bad port": "https://portal.example.test:abc",
        "Origin null": "null",
        "bracketed host": "https://[::1]",
        "IPv4 in brackets": "https://[192.0.2.1]",
        "bracketed host that isn't an address": "https://[zz]",
        "text before the bracket": "https://x[::1]",
        "unclosed bracket": "https://[::1",
        "IPvFuture host": "https://[v1.x]",
        "bad IPvFuture host": "https://[vz]",
        "text after the bracket": "https://[::1]x",
        "port out of range": "https://portal.example.test:70000",
    }
    for name, origin in origins.items():
        await h.same(f"403 POST /api/login/options with {name}", "POST", "/api/login/options", headers=h.headers(cookie=False, origin=origin))
    await login_refusals(h)
    await h.same("403 POST /api/login/finish with an Origin from the old address", "POST", "/api/login/finish", headers=h.headers(cookie=False, origin="https://old.example.test", extra={"Host": "old.example.test"}), json=finish)


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def assertion(ceremony, *, credential_id, sign, count, flags=0x05, rp_id=HOST, client=None, client_bytes=None, attested=b"", challenge=None, **change):
    """A sign-in answer built by hand: signed with `sign`, so only what the caller changed is wrong."""
    data = {"type": "webauthn.get", "challenge": ceremony["publicKey"]["challenge"] if challenge is None else challenge, "origin": ORIGIN, **(client or {})}
    client_json = client_bytes if client_bytes is not None else json.dumps(data).encode()
    auth = hashlib.sha256(rp_id.encode()).digest() + bytes([flags]) + count.to_bytes(4, "big") + attested
    signature = sign(auth + hashlib.sha256(client_json).digest())
    credential = {"id": b64(credential_id), "clientDataJSON": b64(client_json), "authenticatorData": b64(auth), "signature": b64(signature)}
    return {"challenge_id": ceremony["challenge_id"], "credential": {**credential, **change}}


async def login_refusals(h: Harness):
    """Every refusal in the sign-in check, each reached with only that one thing wrong."""
    key = h.key
    ec_sign = lambda k: lambda message: k.sign(message, ec.ECDSA(hashes.SHA256()))  # noqa: E731
    counts = iter(range(100, 10_000))

    def own(**options):
        return lambda ceremony: assertion(ceremony, credential_id=key.credential_id, sign=ec_sign(key.key), count=next(counts), **options)

    cases = {
        "200 a plain hand-built sign-in": own(),
        "400 user verification flag clear": own(flags=0x01),
        "400 user presence flag clear": own(flags=0x04),
        "400 crossOrigin true": own(client={"crossOrigin": True}),
        "400 crossOrigin a non-empty string": own(client={"crossOrigin": "no"}),
        "200 crossOrigin 0": own(client={"crossOrigin": 0}),
        "400 signed over another challenge": own(challenge=b64(b"\x07" * 32)),
        "400 challenge that is a number": own(challenge=5),
        "400 authenticator data for another RP id": own(rp_id="other.example.test"),
        "400 registration ceremony type": own(client={"type": "webauthn.create"}),
        "400 no ceremony type": own(client_bytes=b'{"challenge": "x", "origin": "' + ORIGIN.encode() + b'"}'),
        "500 origin that is a list": own(client={"origin": [ORIGIN]}),
        "400 credential id null": own(id=None),
        "400 client data null": own(clientDataJSON=None),
        "400 signature with a byte appended": None,
        "400 AT flag, attested data too short": own(flags=0x45, attested=b"\x00" * 10),
        "400 AT flag, credential id truncated": own(flags=0x45, attested=b"\x00" * 16 + b"\x00\x20" + b"short"),
        "400 AT flag, key not CBOR": own(flags=0x45, attested=b"\x00" * 16 + b"\x00\x01" + b"k" + b"\xa5"),
        "400 AT flag, key not a map": own(flags=0x45, attested=b"\x00" * 16 + b"\x00\x01" + b"k" + cbor([1])),
        "400 AT flag, key with a truncated string": own(flags=0x45, attested=b"\x00" * 16 + b"\x00\x01" + b"k" + b"\xa1\x01\x58\x10ab"),
        "400 AT flag, key with a CBOR tag": own(flags=0x45, attested=b"\x00" * 16 + b"\x00\x01" + b"k" + b"\xc0"),
    }
    numbers = key.key.public_key().public_numbers()
    cose = cbor({1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")})
    cases["200 AT flag with attested data"] = own(flags=0x45, attested=b"\x00" * 16 + len(key.credential_id).to_bytes(2, "big") + key.credential_id + cose)

    def appended(ceremony):
        answer = own()(ceremony)
        raw = base64.urlsafe_b64decode(answer["credential"]["signature"] + "==")
        answer["credential"]["signature"] = b64(raw + b"\x00")
        return answer
    cases["400 signature with a byte appended"] = appended

    def utf16(ceremony):
        text = json.dumps({"type": "webauthn.get", "challenge": ceremony["publicKey"]["challenge"], "origin": ORIGIN})
        return own(client_bytes=text.encode("utf-16"))(ceremony)
    cases["200 client data in UTF-16"] = utf16
    cases["400 client data with a UTF-8 surrogate"] = lambda c: own(client_bytes=json.dumps({"type": "webauthn.get", "challenge": c["publicKey"]["challenge"]}).encode()[:-1] + b', "origin": "\xed\xa0\x80"}')(c)
    cases["400 client data in UTF-32 with a code point past U+10FFFF"] = own(client_bytes=b'"\x00\x00\x00' + b"\x00\x00\x11\x00" + b'"\x00\x00\x00')

    rsa_sign = lambda message: key.rsa.sign(message, padding.PKCS1v15(), hashes.SHA256())  # noqa: E731
    cases["200 RS256 passkey"] = lambda c: assertion(c, credential_id=b"rsa-passkey", sign=rsa_sign, count=1)
    cases["400 RS256 passkey, bad signature"] = lambda c: assertion(c, credential_id=b"rsa-passkey", sign=lambda m: b"\x01" * 256, count=2)
    cases["200 stored key with a float alg and crv true"] = lambda c: assertion(c, credential_id=b"loose-passkey", sign=ec_sign(key.loose.key), count=1)
    for name in STORED_KEYS:
        cases[f"stored key: {name}"] = lambda c, name=name: assertion(c, credential_id=name.encode(), sign=ec_sign(key.key), count=1)

    cases["500 credential that is a list"] = lambda c: {"challenge_id": c["challenge_id"], "credential": [1]}
    cases["500 credential that is a string"] = lambda c: {"challenge_id": c["challenge_id"], "credential": "abc"}
    for name, sign in cases.items():
        h.http_result(f"POST /api/login/finish: {name}", await ceremony_pair(h, sign), native=h.native("POST", "/api/login/finish"))

    # Ceremony A answered with ceremony B's challenge, then B still finishes.
    answers = []
    for side in h.sides:
        first, second = [json.loads((await h.call(side, "POST", "/api/login/options", headers=h.headers(cookie=False)))[2]) for _ in range(2)]
        count = next(counts)
        crossed = assertion(first, credential_id=key.credential_id, sign=ec_sign(key.key), count=count, challenge=second["publicKey"]["challenge"])
        answers.append([await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json=payload) for payload in (
            crossed, assertion(second, credential_id=key.credential_id, sign=ec_sign(key.key), count=next(counts)))])
    h.compare_group("400 POST /api/login/finish ceremony A with B's challenge, then B signs in",
                    [(pair, {"native": True}) for pair in zip(*answers, strict=True)])

    # Expiry: a ceremony lives 300 seconds. Move both servers' clocks, then finish.
    for offset, name in ((290, "200 finished after 290 seconds"), (301, "400 finished after 301 seconds")):
        answers = []
        for side in h.sides:
            ceremony = json.loads((await h.call(side, "POST", "/api/login/options", headers=h.headers(cookie=False)))[2])
            side.clock.write_text(str(offset))
            try:
                answers.append(await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json=own()(ceremony)))
            finally:
                side.clock.write_text("0")
        h.http_result(f"POST /api/login/finish {name}", answers, native=True)


async def piece_cases(h: Harness):
    """Each route piece's cases (`cases_<piece>.py` beside this file), in name order: `run(h)`."""
    sys.modules.setdefault("harness", sys.modules[__name__])
    for path in sorted(HERE.glob("cases_*.py")):
        spec = importlib.util.spec_from_file_location(path.stem, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        await module.run(h)


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--routes", type=Path, default=HERE / "routes.json")
    parser.add_argument("--alone", action="store_true")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--record", type=Path)
    modes.add_argument("--replay", type=Path)
    args = parser.parse_args()
    routes = args.routes.resolve()
    table = json.loads(routes.read_text())
    alone = args.alone or bool(args.replay)
    if (alone or args.record) and any(row["mode"] != "native" for row in table):
        parser.error("use bun server/parity/flip.ts <out> and pass --routes <out> for an all-native table")
    fixture = HERE / "requests.expected.jsonl.gz"
    expected = args.replay or (fixture if fixture.exists() and not args.record and all(row["mode"] == "native" for row in table) else None)
    link_module.Peer = RecordingPeer
    with ExitStack() as stack:
        tmp = stack.enter_context(tempfile.TemporaryDirectory(prefix="portal-parity-", delete=not os.environ.get("PARITY_KEEP")))
        draft = Path(tmp) / "recording.gz"
        output_writer = stack.enter_context(ExitStack())
        output = output_writer.enter_context(writer(draft)) if args.record else None
        original = stack.enter_context(gzip.open(expected, "rt", encoding="ascii")) if expected else None
        recording = Recording(record=output, expected=original, replay=bool(args.replay))
        print(f"work dir: {tmp}")
        root = Path(tmp)
        WORK_ROOT.set(root)
        data, fake, key, login_token, report = seed(root)
        sides = []
        for name in ("front",) if args.replay else ("python", "front"):
            (root / name).mkdir()
            shutil.copytree(data, root / name / "data")
            side = Side(name, root / name / "data", copy.deepcopy(fake), root / name)
            side.fake.image_dir = fake.image_dir
            sides.append(side)
        timeout = aiohttp.ClientTimeout(total=120)
        try:
            for side in sides:
                behind = routes if side.name == "front" else None
                await side.start(free_pair(), behind, alone=alone and behind is not None, replay=bool(args.replay))
            async with (
                aiohttp.ClientSession(auto_decompress=False, cookie_jar=aiohttp.DummyCookieJar(), timeout=timeout) as http,
                aiohttp.ClientSession() as agents,
            ):
                for side in sides:
                    await side.dial(agents)
                h = Harness(None if args.replay else sides[0], sides[-1], http, key, login_token, report, table, alone=alone, recording=recording)
                await forwarded(h)
                await login(h)
                await piece_cases(h)
                # Last: a gateway running other code makes Python hand over to a fresh server and exit.
                await h.same("loopback 409 /gateway with other code", "GET", "/gateway?code=other", local=True, headers={"Authorization": f"Bearer {TOKEN}"})
        finally:
            for side in sides:
                await side.stop()
        recording.check_end()
        if output is not None and not h.failed:
            output_writer.close()
            shutil.copyfile(draft, args.record)
            print(f"recorded {recording.count} entries ({args.record.stat().st_size} bytes)")
        print(f"{recording.count} cases; {h.live_only} live-only")
        notes = [f"{n.where} {n.name}{' (native routes only)' if n.native_only else ''} ({n.reason})" for n in NORMALIZE]
        print(f"normalized: {', '.join(notes)}")
        print(f"{len(h.failed)} failed" if h.failed else "all matched")
        return 1 if h.failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
