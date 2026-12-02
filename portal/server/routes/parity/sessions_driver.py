"""Runs session route scenarios through the real Python portal (server.py over hub.py) and prints one JSON line each.

    portal/.venv/bin/python -I sessions_driver.py <scenarios.json>

Each scenario gets a fresh portal.db with one passkey signed in, a Hub over a scripted backend
(canned answers, every call recorded), and the given hub state and store rows. Each request goes
through the app as a browser sends it; out come the status, content type and body of every answer,
every backend call, and the stored `seen:` marks. sessions.test.ts runs the same through the port.
"""

import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "dashboard"))

from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from portal.hub import Hub  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal import store as store_module  # noqa: E402
from portal.store import Store  # noqa: E402

ORIGIN = "https://portal.example.test"


class Backend:
    def __init__(self, calls, world):
        self.calls = calls
        self.world = world

    def _answer(self, name, *args):
        self.calls.append([name, *args])
        return json.loads(json.dumps(self.world.get(name)))

    def sessions(self):
        return self._answer("sessions") or []

    def archived_sessions(self):
        return self._answer("archived_sessions") or []

    def thread(self, session, cache=True):
        self.calls.append(["thread", session])
        return json.loads(json.dumps(self.world.get("threads", {}).get(session)))

    def chat_of(self, session):
        self.calls.append(["chat_of", session])
        return self.world.get("chats", {}).get(session)


def seed(store, hub, scenario):
    for group in scenario.get("groups", []):
        made = store.create_group(group["name"])
        for chat in group.get("chats", []):
            store.set_chat_group(chat, made["id"])
    for chat, meta in scenario.get("thread_meta", {}).items():
        store.set_thread_meta(chat, **meta)
    for key, value in scenario.get("meta", {}).items():
        store.set_meta(key, value)
    given = scenario.get("hub", {})
    hub.running.update(given.get("running", []))
    hub.unread.update(given.get("unread", []))
    if "inboxes" in given:
        hub.inboxes = None if given["inboxes"] is None else set(given["inboxes"])
    if "connected" in given:
        hub.connected = given["connected"]
    hub.status.update(given.get("status", {}))
    hub.titles.update(given.get("titles", {}))
    for rid, request in given.get("requests", {}).items():
        hub.requests[rid] = request


async def run(scenario):
    calls = []
    # Group ids are random; number them so both sides name a group the same.
    made = iter(range(1, 1000))
    store_module.secrets.token_hex = lambda n: f"{next(made):0{n * 2}x}"
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "portal.db")
        store.add_credential(b"passkey", b"key", 0, "phone")
        token = store.start_login(b"passkey")
        hub = Hub(Backend(calls, scenario.get("world", {})))
        portal = Portal(hub, store, origin=ORIGIN, web_root=tmp)
        seed(store, hub, scenario)
        answers = []
        async with TestClient(TestServer(portal.app())) as client:
            for step in scenario["requests"]:
                headers = {"Host": "portal.example.test"}
                if step.get("signed_in", True):
                    headers["Cookie"] = f"__Host-portal={token}"
                response = await client.request(step.get("method", "GET"), step["path"], headers=headers, skip_auto_headers=["User-Agent"])
                body = await response.read()
                answers.append([response.status, response.headers.get("Content-Type"), body.decode("utf-8", "replace")])
        seen = {key: value for key, value in (store._run("SELECT key, value FROM meta") or []) if key.startswith("seen:")}
    return {"answers": answers, "calls": calls, "seen": seen}


def main():
    for scenario in json.loads(Path(sys.argv[1]).read_text()):
        print(json.dumps(asyncio.run(run(scenario))))


main()
