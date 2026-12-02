"""Runs push parity cases through the real Python push.py and prints one JSON line per case.

python -I push_driver.py run <cases.json> <root>     one line per case
python -I push_driver.py load <pem path> <subject> <scalar>    public key; scalar used only if creating

Every source of chance is injected: each new P-256 key (the VAPID key, each push's sender key) is
the next scalar from the case, each salt is the next 16-byte pattern, the clock is the case's.
ECDSA's own nonce can't be injected (push.py signs without RFC 6979), so the token's signature is
printed as is and push.test.ts checks it against the public key on both sides.
"""

import asyncio
import json
import logging
import sys
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import ec

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dashboard"))
from portal import push
from portal.store import Store


class World:
    def __init__(self, case):
        self.scalars = [int(s, 16) for s in case.get("scalars", [])]
        self.salts = 0
        self.clock = case.get("clock", 1764633600.75)

    def generate_private_key(self, curve):
        return ec.derive_private_key(self.scalars.pop(0), curve)

    def urandom(self, n):
        self.salts += 1
        return bytes([self.salts]) * n


class Reply:
    """The push service's answer. Entering it yields once, as a real request does, then raises a
    transport failure the case names or hands back the status."""

    def __init__(self, status):
        self.status = status

    async def __aenter__(self):
        await asyncio.sleep(0)
        if isinstance(self.status, str):
            raise type(self.status, (Raised,), {})()
        return self

    async def __aexit__(self, *_):
        return False


class Raised(Exception):
    """A transport failure from the push service, named as the case says."""


class FakeHttp:
    def __init__(self, replies):
        self.replies = replies
        self.sent = []

    def post(self, endpoint, *, data, timeout, headers):
        self.sent.append({"endpoint": endpoint, "headers": list(headers.items()), "body": data.hex(), "timeout": timeout.total})
        return Reply(self.replies.get(endpoint, 201))


class Lines(logging.Handler):
    def __init__(self):
        super().__init__()
        self.lines = []

    def emit(self, record):
        self.lines.append(record.getMessage())


def error_of(error):
    return [type(error).__name__, str(error)]


def run_case(case, root):
    root.mkdir(parents=True, exist_ok=True)
    world = World(case)
    saved = push.ec.generate_private_key, push.os.urandom, push.time.time
    push.ec.generate_private_key = world.generate_private_key
    push.os.urandom = world.urandom
    push.time.time = lambda: world.clock
    lines = Lines()
    logger = logging.getLogger("hermes.portal")
    logger.addHandler(lines)
    out = {}
    try:
        key_path = root / case.get("path", "vapid.pem")
        if case.get("mkdir"):
            key_path.mkdir(parents=True)
        if "pem" in case:
            key_path.write_text(case["pem"])
        try:
            vapid = push.Vapid(key_path, case.get("subject", "mailto:owner@example.test"))
        except Exception as error:  # noqa: BLE001 - the class and message are what's compared
            return {"vapid": error_of(error)}
        out["public_key"] = vapid.public_key
        out["pem"] = key_path.read_text()
        out["mode"] = oct(key_path.stat().st_mode & 0o777)
        headers = []
        for endpoint in case.get("headers", []):
            try:
                headers.append({"ok": vapid.header(endpoint)})
            except Exception as error:  # noqa: BLE001
                headers.append({"error": error_of(error)})
        out["headers"] = headers
        encrypted = []
        for payload, p256dh, auth in case.get("encrypt", []):
            try:
                encrypted.append({"ok": push.encrypt(payload.encode(), p256dh, auth).hex()})
            except Exception as error:  # noqa: BLE001
                encrypted.append({"error": error_of(error)})
        out["encrypt"] = encrypted
        if "notify" in case:
            store = Store(root / "portal.db")
            for endpoint, keys in case.get("subscriptions", []):
                store.add_push(endpoint, keys)
            http = FakeHttp(case.get("replies", {}))
            sent = asyncio.run(push.Pusher(http, store, vapid).notify(*case["notify"]))
            out["notify"] = {"delivered": sent, "requests": http.sent, "kept": store.pushes()}
            store.db.close()
        out["logs"] = lines.lines
        return out
    finally:
        logger.removeHandler(lines)
        push.ec.generate_private_key, push.os.urandom, push.time.time = saved


def main():
    if sys.argv[1] == "load":
        # Only fixture keys may be persisted by this driver. Loading an existing key does not use this.
        push.ec.generate_private_key = lambda curve: ec.derive_private_key(int(sys.argv[4], 16), curve)
        try:
            vapid = push.Vapid(Path(sys.argv[2]), sys.argv[3])
            sys.stdout.write(json.dumps({"public_key": vapid.public_key}))
        except Exception as error:  # noqa: BLE001
            sys.stdout.write(json.dumps({"error": error_of(error)}))
        return
    cases = json.loads(Path(sys.argv[2]).read_text())
    root = Path(sys.argv[3])
    for i, case in enumerate(cases):
        sys.stdout.write(json.dumps(run_case(case, root / str(i))) + "\n")


if __name__ == "__main__":
    main()
