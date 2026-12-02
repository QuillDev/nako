"""The real Python GatewayLink, served for the link parity check (link.test.ts).

    portal/.venv/bin/python -I link_host.py <workdir>

It serves the portal's real loopback app (`Portal.local_app`, token check included) with a
GatewayLink on a free loopback port, prints {"port": n}, then reads one JSON command per line on
stdin and answers one JSON line per command. The hub behind the link is a recorder: every call the
agent makes, every frame broadcast, every on_change and on_stale lands in one ordered log, as text
from json.dumps, so the Bun host (link_host.ts) can be compared with it line for line.

Call ids come from a counter and calls time out after CALL_TIMEOUT_S, the same on both sides.
"""

import asyncio
import itertools
import json
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "dashboard"))

from aiohttp.test_utils import TestServer  # noqa: E402
from portal import link as link_module  # noqa: E402
from portal.link import GatewayLink, Peer  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402

TOKEN = "parity-token"
CODE = "parity-code"
CALL_TIMEOUT_S = 0.4
MAX_FRAME = 4096

ids = (f"id{n}" for n in itertools.count(1))
link_module.secrets = types.SimpleNamespace(token_hex=lambda _n: next(ids))
Peer.call.__kwdefaults__["timeout"] = CALL_TIMEOUT_S
link_module.MAX_FRAME = MAX_FRAME
log = []


def dumps(value):
    return json.dumps(value, default=str)


class RecordingHub:
    """The hub as the link sees it, with the real Hub's signatures (so a call with the wrong
    arguments fails as it would), recording each call. A chat named `fail-value`,
    `fail-connection` or `fail-other` makes turn_started raise that kind of error."""

    def __init__(self):
        self.hermes_build = None
        self.inboxes = "listed"
        self.connected = None
        self.backend = None

    async def broadcast(self, frame):
        log.append(["broadcast", dumps(frame)])

    async def _heard(self, name, *args):
        log.append(["hub", name, dumps(list(args))])

    async def turn_started(self, chat):
        await self._heard("turn_started", chat)
        if chat == "fail-value":
            raise ValueError("No such chat")
        if chat == "fail-connection":
            raise ConnectionError("gone")
        if chat == "fail-other":
            raise RuntimeError("broke")

    async def turn_finished(self, chat, outcome):
        await self._heard("turn_finished", chat, outcome)

    async def outgoing(self, chat, message_id, text):
        await self._heard("outgoing", chat, message_id, text)

    async def ask(self, chat, request):
        await self._heard("ask", chat, request)

    async def tool(self, session, call_id, name, context, state):
        await self._heard("tool", session, call_id, name, context, state)
        return {"seen": "tool", "args": [session, call_id, name, context, state]}

    async def message_steered(self, chat, message_id, row_id=None):
        await self._heard("message_steered", *((chat, message_id) if row_id is None else (chat, message_id, row_id)))

    async def sync_turns(self, turns):
        await self._heard("sync_turns", turns)

    async def secrets_changed(self):
        await self._heard("secrets_changed")

    async def providers_changed(self):
        await self._heard("providers_changed")

    async def mcp_changed(self):
        await self._heard("mcp_changed")


for _name in link_module.HUB_CALLS:
    if _name != "sessions_changed":
        _fn = getattr(RecordingHub, _name)
        _fn.__qualname__ = f"Hub.{_name}"
        _fn.__module__ = "portal.hub"


class Offline:
    def thread(self, *args):
        return {"offline": "thread", "args": list(args)}

    def chat_of(self, *args):
        return "chat-from-disk"

    def title_of(self, *args):
        return None

    def search_sessions(self, *args):
        return [{"id": "s1"}]


async def main():
    work = Path(sys.argv[1])
    store = Store(work / "portal" / "portal.db")
    hub = RecordingHub()

    async def on_change(connected):
        log.append(["on_change", connected, hub.inboxes])

    link = GatewayLink(CODE, store=store, default_home=str(work / "home"), on_change=on_change, on_stale=lambda: log.append(["on_stale"]))
    link.serve(hub)
    portal = Portal(hub, store, origin="http://portal.example.test", web_root=work)
    server = TestServer(portal.local_app(TOKEN, link), host="127.0.0.1")
    await server.start_server()
    print(json.dumps({"port": server.port}), flush=True)
    calls = {}
    reader = asyncio.StreamReader()
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)

    async def outcome(task):
        try:
            return {"result": dumps(await task)}
        except Exception as error:  # noqa: BLE001 - the error's kind and text are what's compared.
            return {"error": [type(error).__name__, str(error)]}

    while line := await reader.readline():
        command = json.loads(line)
        op = command["op"]
        if op == "call":
            method, args = command["method"], command.get("args", [])
            if method == "inbound":
                files = [{**f, "data": f["data"].encode()} for f in args[2]]
                coro = link.inbound(args[0], args[1], files, *args[3:])
            else:
                coro = link.call(method, *args)
            calls[command["tag"]] = asyncio.get_running_loop().create_task(coro)
            answer = {}
        elif op == "await":
            answer = await outcome(calls.pop(command["tag"]))
        elif op == "set_active":
            answer = await outcome(asyncio.ensure_future(link.set_active_backend(command["name"])))
        elif op == "offline":
            link.offline = Offline() if command["on"] else None
            answer = {}
        elif op == "state":
            answer = {
                "state": dumps(link.backend_state()),
                "connected": link.connected,
                "routed": link.routed,
                "active_home": str(link.active_home),
                "hermes_build": dumps(hub.hermes_build),
                "saved": dumps(store.meta("backend", None)),
            }
        elif op == "log":
            answer = {"log": log[:]}
            log.clear()
        else:
            answer = {"error": ["unknown op", op]}
        print(json.dumps(answer), flush=True)
    await server.close()


asyncio.run(main())
