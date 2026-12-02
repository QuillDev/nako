"""Runs chat edit route cases through server.py's real handlers over a scripted hub; one JSON line per case.

    portal/.venv/bin/python -I writes_driver.py <cases.json>

The hub is scripted (FakeHub): each method logs its call and answers from the case's `answers`
(`{"raise": "value" | "offline" | "crash", "message": ...}` raises instead). The routes are what's
compared; the hub itself has its own parity check. writes.test.ts runs the same through the port.
"""

import asyncio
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


class Backend:
    def __init__(self, hub):
        self.hub = hub

    def __getattr__(self, name):
        if name not in ("chat_votes", "set_vote"):
            raise AttributeError(name)
        return lambda *args: self.hub.answer_for(name, list(args))


class FakeHub:
    def __init__(self, case):
        self.case = case
        self.log = []
        self.connected = case.get("connected", True)
        self.running = set(case.get("running", []))
        self.inboxes = None
        self.sign_off_on = True
        self.backend = Backend(self)

    def answer_for(self, name, args):
        self.log.append([name, *args])
        answer = self.case.get("answers", {}).get(name)
        if isinstance(answer, dict) and "raise" in answer:
            kind = answer["raise"]
            if kind == "value":
                raise ValueError(answer.get("message", "nope"))
            if kind == "offline":
                raise ConnectionError("Nako is offline")
            raise RuntimeError("broken")
        return json.loads(json.dumps(answer))

    async def session_model(self, session):
        return self.answer_for("sessionModel", [session])

    async def set_session_model(self, session, body):
        return self.answer_for("setSessionModel", [session, body])

    async def processes(self, session):
        return self.answer_for("processes", [session])

    async def process_log(self, session, proc, lines=200):
        return self.answer_for("processLog", [session, proc, lines])

    async def command(self, session, text):
        return self.answer_for("command", [session, text])

    async def interrupt(self, session):
        return self.answer_for("interrupt", [session])

    async def archive(self, session, archived=True):
        return self.answer_for("archive", [session, archived])

    async def pin(self, session, pinned):
        return self.answer_for("pin", [session, pinned])

    async def rename(self, session, title):
        return self.answer_for("rename", [session, title])

    async def answer(self, request_id, result):
        return self.answer_for("answer", [request_id, result])


class FakePrs:
    def __init__(self, hub):
        self.hub = hub

    async def for_session(self, session, *, refresh=False, passive=False):
        return self.hub.answer_for("forSession", [session, refresh, passive])


async def run(case):
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "portal.db")
        store.add_credential(b"passkey", b"key", 0, "phone")
        token = store.start_login(b"passkey")
        hub = FakeHub(case)
        portal = Portal(hub, store, origin=ORIGIN, web_root=tmp, prs=FakePrs(hub) if case.get("prs", True) else None)
        out = []
        async with TestClient(TestServer(portal.app())) as client:
            for step in case["requests"]:
                headers = {"Host": HOST}
                if step.get("origin", ORIGIN):
                    headers["Origin"] = step.get("origin", ORIGIN)
                if step.get("signed_in", True):
                    headers["Cookie"] = f"__Host-portal={token}"
                body = step.get("body")
                if body is not None:
                    headers["Content-Type"] = "application/json"
                response = await client.request(step["method"], step["path"], headers=headers, data=None if body is None else body.encode(), skip_auto_headers=["User-Agent", "Content-Type"])
                raw = await response.read()
                out.append([response.status, response.headers.get("Content-Type"), raw.decode("utf-8", "replace"), hub.log])
                hub.log = []
        store.db.close()
    return out


def main():
    for case in json.loads(Path(sys.argv[1]).read_text()):
        print(json.dumps(asyncio.run(run(case))))


main()
