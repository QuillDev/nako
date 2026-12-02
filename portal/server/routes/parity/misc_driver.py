"""Run the real Python routes and collaborators against the misc parity script."""

import asyncio
import json
import sys
from pathlib import Path

portal_root = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(portal_root / "tests"))
from conftest import FakeGateway  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402
from portal.hub import Hub  # noqa: E402
from portal.machine_load import MachineLoad  # noqa: E402
from portal.prs import PRService  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402
from portal.voice import KINDS  # noqa: E402

ORIGIN = "https://portal.example.test"


class Agent:
    tracked = {"model", "models", "set_model_options", "sign_off_model", "sign_off_models", "set_sign_off_model", "secret", "chat_of"}

    def __init__(self, case):
        self.fake = FakeGateway()
        self.calls = []
        self.fake.model_controls = not case.get("disabled")
        if not case.get("noKey"):
            self.fake.set_secret("EXAMPLE_VOICE_KEY", "bad" if case.get("badKey") else "synthetic")
        self.fake.add_session("chat-1", "Example", chat="example-chat")

    def __getattr__(self, name):
        method = getattr(self.fake, name)
        if name not in Agent.tracked:
            return method

        def call(*args):
            self.calls.append([name, *args])
            return method(*args)

        return call


async def run(case, fixture, root):
    store = Store(root / "portal.db")
    store.add_credential(b"passkey", b"key", 0, "phone")
    token = store.start_login(b"passkey")
    if not case.get("noVoice"):
        store.set_meta("voice:default", fixture["voice"])
    agent = Agent(case)
    hub = Hub(agent)
    hub.connected = not case.get("offline")
    frames = []

    async def broadcast(frame):
        frames.append(frame)

    hub.broadcast = broadcast
    collects = 0

    def collect(viewer):
        nonlocal collects
        collects += 1
        return {"viewer": viewer or "example", "taken_at": 1700000000 + collects, "prs": [], "merged": []}

    proc = root / "proc"
    proc.mkdir()
    for name, text in fixture["proc"].items():
        (proc / name).write_text(text)
    prs = PRService(store, collector=collect, clock=lambda: 0, on_update=lambda: hub.broadcast({"kind": "prs.changed"}))
    load = MachineLoad(proc, clock=lambda: 0)
    disabled = case.get("disabled")
    portal = Portal(hub, store, origin=ORIGIN, web_root=root, prs=None if disabled else prs, machine_load=None if disabled else load)
    results = []
    async with TestClient(TestServer(portal.app()), auto_decompress=False) as client:
        for step in case["requests"]:
            if "stat" in step:
                (proc / "stat").write_text(step["stat"])
            headers = {"Host": "portal.example.test", "Origin": "https://elsewhere.example.test" if step.get("elsewhere") else ORIGIN}
            if not step.get("signedOut"):
                headers["Cookie"] = f"__Host-portal={token}"
            if "encoding" in step:
                headers["Accept-Encoding"] = step["encoding"]
            body = step.get("body")
            if body is not None:
                headers["Content-Type"] = "application/json"
            response = await client.request(step["method"], step["path"], headers=headers, data=body, skip_auto_headers=["Accept-Encoding"])
            raw = await response.read()
            results.append([
                response.status, response.headers.get("Content-Type"), response.headers.get("Content-Encoding"),
                response.headers.get("Content-Length"), raw.hex(), agent.calls[:], frames[:], store.meta("signoff", None),
                store.thread_meta_map(),
            ])
            agent.calls.clear()
            frames.clear()
    store.db.close()
    return results


async def main():
    fixture = json.loads(Path(sys.argv[1]).read_text())
    KINDS["elevenlabs"].base = fixture["base"]
    root = Path(sys.argv[2])
    for i, case in enumerate(fixture["cases"]):
        folder = root / f"python-{i}"
        folder.mkdir()
        print(json.dumps(await run(case, fixture, folder)))


asyncio.run(main())
