"""Runs owner route cases through server.py's real handlers over a scripted hub; one JSON line per case.

    portal/.venv/bin/python -I owner_driver.py <cases.json>

The hub, its backend and the link's picker are scripted: each call is logged and answered from the
case's `answers` (`{"raise": "value" | "offline" | "crash", "message": ...}` raises instead). The
restart panel's one-second watchdog is left out: it isn't a route, and its ticks would race the
requests. owner.test.ts runs the same through the port.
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


class Script:
    def __init__(self, case):
        self.case = case
        self.log = []

    def answer(self, name, args):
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


class Backend:
    def __init__(self, script):
        self.script = script

    def use_profile(self, name):
        return self.script.answer("use_profile", [name])

    async def restart_work(self):
        return self.script.answer("restart_work", [])

    async def restart_thread(self, row, resume):
        return self.script.answer("restart_thread", [row, resume])

    async def gateway_handoff(self):
        return self.script.answer("gateway_handoff", [])


class Picker(Backend):
    def backend_state(self):
        return self.script.answer("backend_state", [])

    async def set_active_backend(self, name):
        return self.script.answer("set_active_backend", [name])


class FakeHub:
    def __init__(self, script, case):
        self.script = script
        self.connected = case.get("connected", True)
        self.inboxes = {"left over"}
        self.sign_off_on = True
        self.backend = (Picker if case.get("backends") else Backend)(script)

    def invalidate_models(self):
        self.script.log.append(["invalidateModels", self.inboxes is None])

    async def broadcast(self, frame):
        self.script.log.append(["broadcast", frame])


class Reader:
    def __init__(self, script, name):
        self.script, self.name = script, name

    def reset(self):
        self.script.log.append([f"{self.name}.reset"])

    def invalidate_home(self):
        self.script.log.append([f"{self.name}.invalidateHome"])


class Ops:
    def __init__(self, script, running):
        self.script, self._running = script, running

    def running(self):
        self.script.log.append(["ops.running"])
        return self._running

    async def start(self, kind):
        self.script.log.append(["ops.start", kind])


class Shown(dict):
    def __init__(self, script):
        super().__init__({"20261202_010101_aaaaaa": (0, set())})
        self.script = script

    def clear(self):
        self.script.log.append(["shown.clear"])
        super().clear()


async def _idle(app):
    """The restart panel's watchdog, left out (see above)."""
    yield


async def run(case):
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(Path(tmp) / "portal.db")
        store.add_credential(b"passkey", b"key", 0, "phone")
        token = store.start_login(b"passkey")
        for key, value in case.get("meta", {}).items():
            store.set_meta(key, value)
        script = Script(case)
        hub = FakeHub(script, case)
        portal = Portal(
            hub, store, origin=ORIGIN, web_root=tmp,
            prs=Reader(script, "prs") if case.get("prs") else None,
            inspector=Reader(script, "inspector") if case.get("inspector") else None,
            environments=object() if case.get("environments") else None,
            machine_load=object() if case.get("machineLoad") else None,
        )
        ops = case.get("ops", {"running": False})
        portal.ops = None if ops is None else Ops(script, ops["running"])
        portal.shown = Shown(script)
        portal.restart_panel.lifecycle = _idle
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
                out.append([response.status, response.headers.get("Content-Type"), raw.decode("utf-8", "replace"), script.log, store.meta("profile", None), store.meta("gateway_restart_plan", None)])
                script.log = []
        store.db.close()
    return out


def main():
    for case in json.loads(Path(sys.argv[1]).read_text()):
        print(json.dumps(asyncio.run(run(case))))


main()
