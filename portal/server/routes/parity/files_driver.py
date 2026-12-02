"""Runs /api/file, logout and passkey removal cases through server.py's real handlers; one JSON line per case.

    HOME=<home> portal/.venv/bin/python -I files_driver.py <cases.json>

The hub is scripted: `open` answers the case's transcript (and logs the call). Three fake sockets
sit in the portal's client list, one per login, so a revoke shows which closed. Out: each answer
(status, headers minus per-hop ones, body length and hash), the hub and socket calls it made, and
the logins left per passkey. files.test.ts runs the same through the port.
"""

import asyncio
import hashlib
import json
import secrets
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "dashboard"))

from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from portal import store as store_module  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402

ORIGIN = "https://portal.example.test"
HOST = "portal.example.test"
NOW = 1764633600.25
SKIPPED = {"date", "server", "content-length", "transfer-encoding", "connection", "keep-alive"}
LOGINS = {"current": b"passkey", "second": b"passkey", "other": b"other-passkey"}


class FakeHub:
    def __init__(self, case):
        self.case = case
        self.log = []
        self.connected = case.get("connected", True)
        self.inboxes = None
        self.sign_off_on = True

    async def open(self, session, results=False, cache=True):
        self.log.append(["open", session])
        thread = self.case.get("transcripts", {}).get(session)
        if thread is None:
            raise ValueError("No such chat")
        return {"messages": thread}

    def leave(self, client):
        self.log.append(["leave", client.name])


class FakeWs:
    def __init__(self, hub, name):
        self.hub, self.name = hub, name

    async def close(self, code=1000, message=b""):
        self.hub.log.append(["close", self.name, code, message.decode()])


class FakeClient:
    def __init__(self, hub, name, token, credential):
        self.name, self.token, self.credential, self.revoked = name, token, credential, False
        self.ws = FakeWs(hub, name)


def answer(status, raw_headers, body):
    headers = sorted([k.decode("latin-1").lower(), v.decode("latin-1")] for k, v in raw_headers if k.decode("latin-1").lower() not in SKIPPED)
    return [status, headers, len(body), hashlib.sha256(body).hexdigest()[:16]]


async def run(case):
    with tempfile.TemporaryDirectory() as tmp:
        made = iter(range(1, 100))
        store_module.secrets.token_urlsafe = lambda _n: f"login-{next(made)}"
        store = Store(Path(tmp) / "portal.db", clock=lambda: NOW)
        store.add_credential(b"passkey", b"key", 0, "phone")
        store.add_credential(b"other-passkey", b"key", 0, "laptop")
        tokens = {name: store.start_login(credential) for name, credential in LOGINS.items()}
        store_module.secrets.token_urlsafe = secrets.token_urlsafe
        hub = FakeHub(case)
        portal = Portal(hub, store, origin=ORIGIN, web_root=tmp, clock=lambda: NOW)
        for name, credential in LOGINS.items():
            portal._clients.add(FakeClient(hub, name, tokens[name], credential))
        out = []
        async with TestClient(TestServer(portal.app()), auto_decompress=False) as client:
            for step in case["requests"]:
                if "hub" in step:
                    hub.connected = step["hub"].get("connected", hub.connected)
                    hub.case = {**hub.case, **step["hub"]}
                    out.append("hub")
                    continue
                headers = {"Host": HOST, **step.get("headers", {})}
                origin = step.get("origin", ORIGIN if step.get("method", "GET") == "POST" else None)
                if origin:
                    headers["Origin"] = origin
                login = step.get("login", "current")
                if login:
                    headers["Cookie"] = f"__Host-portal={tokens[login]}"
                response = await client.request(step.get("method", "GET"), step["path"], headers=headers, skip_auto_headers=["User-Agent", "Accept-Encoding"])
                body = await response.read()
                out.append([*answer(response.status, response.raw_headers, body), sorted(hub.log)])
                hub.log = []
        logins = {name.decode(): n for name, n in store._run("SELECT credential_id, count(*) FROM logins GROUP BY credential_id ORDER BY credential_id")}
        credentials = [row[0].decode() for row in store._run("SELECT id FROM credentials ORDER BY id")]
        store.db.close()
    return {"answers": out, "logins": logins, "credentials": credentials}


def main():
    for case in json.loads(Path(sys.argv[1]).read_text()):
        print(json.dumps(asyncio.run(run(case))))


main()
