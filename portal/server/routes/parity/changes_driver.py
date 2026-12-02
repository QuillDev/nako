"""Run settings cases through server.py and the real hub, with scripted agent replies."""

import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "dashboard"))

from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from portal.hub import Hub  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402

ORIGIN = "https://portal.example.test"


class Backend:
    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def __getattr__(self, method):
        def call(*args):
            self.calls.append([method, *args])
            answer = self.answers.get(method)
            if isinstance(answer, dict) and "raise" in answer:
                raise {"value": ValueError, "other": RuntimeError, "connection": ConnectionError}[answer["raise"]](answer["message"])
            return answer
        return call


class Tab:
    def __init__(self):
        self.frames = []

    async def send_text(self, raw):
        self.frames.append(raw)


async def run(case):
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "portal.db")
        store.add_credential(b"passkey", b"key", 0, "phone")
        token = store.start_login(b"passkey")
        backend = Backend(case.get("answers", {}))
        hub = Hub(backend)
        hub.connected = case.get("connected", True)
        tabs = [Tab(), Tab()]
        for tab in tabs:
            hub.join(tab)
        app = Portal(hub, store, origin=ORIGIN, web_root=tmp).app()
        out = []
        async with TestClient(TestServer(app)) as client:
            for step in case["requests"]:
                headers = {"Host": "portal.example.test"}
                if origin := step.get("origin", ORIGIN):
                    headers["Origin"] = origin
                if step.get("signedIn", True):
                    headers["Cookie"] = f"__Host-portal={token}"
                body = step.get("body")
                if body is not None:
                    headers["Content-Type"] = "application/json"
                response = await client.request(step["method"], step["path"], headers=headers, data=None if body is None else body.encode(), skip_auto_headers=["User-Agent", "Content-Type"])
                out.append([response.status, response.headers.get("Content-Type"), await response.text(), backend.calls[:], [tab.frames[:] for tab in tabs]])
                backend.calls.clear()
                for tab in tabs:
                    tab.frames.clear()
        store.db.close()
    return out


if __name__ == "__main__":
    for case in json.loads(Path(sys.argv[1]).read_text()):
        print(json.dumps(asyncio.run(run(case))))
