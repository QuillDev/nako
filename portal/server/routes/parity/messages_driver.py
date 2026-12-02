"""Runs message route cases through server.py's real handlers over a scripted hub; one JSON line per case.

    portal/.venv/bin/python -I messages_driver.py <cases.json>

Each request's body is given as base64 with its Content-Type. The hub is scripted: create and send
log what they were handed (file data as its length and a hash) and answer from the case. The routes
and aiohttp's form reading are what's compared. messages.test.ts runs the same through the port.
"""

import asyncio
import base64
import hashlib
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "dashboard"))

from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402

ORIGIN = "https://portal.example.test"
HOST = "portal.example.test"


def shown(files):
    return [{"filename": f["filename"], "content_type": f["content_type"], "size": len(f["data"]), "sha256": hashlib.sha256(f["data"]).hexdigest()[:16]} for f in files]


class FakeHub:
    def __init__(self, case):
        self.case = case
        self.log = []
        self.connected = case.get("connected", True)
        self.inboxes = None
        self.sign_off_on = True

    def _answer(self, name):
        answer = self.case.get("answers", {}).get(name, {"status": "sent"})
        if isinstance(answer, dict) and "raise" in answer:
            if answer["raise"] == "value":
                raise ValueError(answer.get("message", "nope"))
            raise ConnectionError("Nako is offline")
        return answer

    async def create(self, text, files=(), title=None, cwd=None, yolo=False, archived=False, sender=None, model=None):
        self.log.append(["create", text, shown(files), title, cwd, yolo, archived, sender, model])
        return {"session": "20261202_000000_000001", **self._answer("create")}

    async def send(self, session, text, files=(), sender=None, client_id=None):
        self.log.append(["send", session, text, shown(files), sender, client_id])
        return self._answer("send")


async def run(case):
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "portal.db")
        store.add_credential(b"passkey", b"key", 0, "phone")
        token = store.start_login(b"passkey")
        hub = FakeHub(case)
        portal = Portal(hub, store, origin=ORIGIN, web_root=tmp)
        out = []
        async with TestClient(TestServer(portal.app())) as client:
            for step in case["requests"]:
                headers = {"Host": HOST, "Origin": ORIGIN}
                if step.get("signed_in", True):
                    headers["Cookie"] = f"__Host-portal={token}"
                if step.get("type") is not None:
                    headers["Content-Type"] = step["type"]
                body = base64.b64decode(step.get("body", ""))
                response = await client.request("POST", step["path"], headers=headers, data=body, skip_auto_headers=["User-Agent", "Content-Type"])
                raw = await response.read()
                out.append([response.status, response.headers.get("Content-Type"), raw.decode("utf-8", "replace"), hub.log])
                hub.log = []
        store.db.close()
    return out


def main():
    for case in json.loads(Path(sys.argv[1]).read_text()):
        print(json.dumps(asyncio.run(run(case))))


main()
