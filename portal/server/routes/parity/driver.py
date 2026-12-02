"""Runs group and loopback parity cases through the real Python handlers and prints what they answered.

    portal/.venv/bin/python -I driver.py setup <cases.json> <root>   each case's portal.db (and state.db) under <root>/<index>
    portal/.venv/bin/python -I driver.py run <cases.json> <root>     one JSON line per step: the answer and the hub calls it made
    portal/.venv/bin/python -I driver.py dump <root> <count>         each case's stored groups, members, thread meta and PR links

The Bun half (run.ts) runs the same cases through routes/groups.ts and routes/local.ts with the same
scripted hub, and parity.test.ts compares the lines as text. The hub is scripted on both sides (FakeHub
here, in run.ts there): the chat core is ported on its own, so these cases pin what the routes do with
what it answers.
"""

import asyncio
import copy
import json
import secrets
import sqlite3
import sys
from pathlib import Path

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "dashboard"))

from portal import store as store_module  # noqa: E402
from portal.group_overview import GroupInspector  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402

ORIGIN = "https://portal.example.test"
HOST = "portal.example.test"
TOKEN = "parity-local-token"
LOGIN = "parity-login"
NOW = 1764633600.25
SKIPPED_HEADERS = {"date", "server", "content-length"}


class Backend:
    def __init__(self, hub):
        self.hub = hub

    def chat_of(self, session):
        self.hub.log.append(["backend.chat_of", session])
        return self.hub.chats.get(session)

    def archived_sessions(self):
        self.hub.log.append(["backend.archived_sessions"])
        return copy.deepcopy(self.hub.state.get("archived", []))


class FakeHub:
    """The hub methods and state the group and loopback routes use, answering from the case's script."""

    def __init__(self, state):
        self.log = []
        self.created = 0
        self.chats = {}
        self.state = {}
        self.backend = Backend(self)
        self.apply(state)

    def apply(self, state):
        self.state.update(copy.deepcopy(state))
        s = self.state
        self.connected = s.get("connected", True)
        self.status = dict(s.get("status", {}))
        self.running = set(s.get("running", []))
        self.requests = dict(s.get("requests", {}))
        for row in s.get("sessions", []):
            self.chats[row["id"]] = row.get("chat")
        for row in s.get("archived", []):
            self.chats[row["id"]] = row.get("chat_id")
        self.chats.update(s.get("chats", {}))

    async def sessions(self):
        self.log.append(["sessions"])
        return copy.deepcopy(self.state.get("sessions", []))

    async def create(self, text, files=(), title=None, cwd=None, yolo=False, archived=False, sender=None, model=None):
        self.log.append(["create", text, list(files), title, cwd, yolo, archived, sender, model])
        if self.state.get("fail_create"):
            raise ValueError(self.state["fail_create"])
        self.created += 1
        session = f"20261202_000000_{self.created:06x}"
        if self.state.get("create_chat", True):
            self.chats[session] = f"chat-{session}"
        return {"session": session, "status": "started", "id": f"msg-{self.created}"}

    async def send(self, session, text, files=(), sender=None, client_id=None):
        self.log.append(["send", session, text, list(files), sender])
        failure = self.state.get("fail_send", {}).get(session)
        if failure == "offline":
            raise ConnectionError("Nako is offline")
        if failure:
            raise ValueError(failure)
        return {"status": "sent"}

    async def archive(self, session, archived=True):
        self.log.append(["archive", session, archived])
        return {"ok": True}

    async def interrupt(self, session):
        self.log.append(["interrupt", session])
        return {"ok": True}

    async def adopt(self, session):
        self.log.append(["adopt", session])
        if self.state.get("fail_adopt"):
            raise ValueError(self.state["fail_adopt"])
        return {"session": session}

    async def open(self, session, results=False, cache=True):
        self.log.append(["open", session, results])
        opened = self.state.get("opened", {}).get(session)
        if opened is None:
            raise ValueError("No such chat")
        return copy.deepcopy(opened)

    async def broadcast(self, message):
        self.log.append(["broadcast", message])


def case_dir(root, index):
    return Path(root) / str(index)


def setup(cases, root):
    for index, case in enumerate(cases):
        where = case_dir(root, index)
        where.mkdir(parents=True)
        store_module.secrets.token_urlsafe = lambda _n: LOGIN
        store = Store(where / "data" / "portal.db", clock=lambda: NOW)
        store.add_credential(b"parity-passkey", b"key", 0, "phone")
        store.start_login(b"parity-passkey")
        store.db.close()
        store_module.secrets.token_urlsafe = secrets.token_urlsafe
        if case.get("state_sql") is not None:
            (where / "home").mkdir()
            db = sqlite3.connect(where / "home" / "state.db")
            db.executescript(case["state_sql"])
            db.commit()
            db.close()


def public_app(portal):
    """The group routes as server.py mounts them, behind the portal's own guard."""
    app = web.Application(middlewares=[portal._guard])
    r = app.router
    r.add_post("/api/sessions/{session}/group", portal._auth(portal.set_group))
    r.add_get("/api/groups", portal._auth(portal.groups))
    r.add_post("/api/groups", portal._auth(portal.create_group))
    r.add_get("/api/groups/{group}", portal._auth(portal.group_overview))
    r.add_get("/api/groups/{group}/overview", portal._auth(portal.group_overview))
    r.add_post("/api/groups/{group}/spawn", portal._auth(portal.group_spawn))
    r.add_post("/api/groups/{group}/broadcast", portal._auth(portal.group_broadcast))
    r.add_post("/api/groups/{group}/archive-idle", portal._auth(portal.group_archive_idle))
    r.add_post("/api/groups/{group}", portal._auth(portal.update_group))
    r.add_post("/api/groups/{group}/remove", portal._auth(portal.delete_group))
    return app


async def run_case(case, where):
    hex_calls = [0]

    def token_hex(nbytes):
        hex_calls[0] += 1
        return f"{hex_calls[0]:0{nbytes * 2}x}"

    store_module.secrets.token_hex = token_hex
    store = Store(where / "data" / "portal.db", clock=lambda: NOW)
    hub = FakeHub(case.get("hub", {}))
    inspector = None
    if case.get("inspector"):
        inspector = GroupInspector(where / "home", preview_hosts=("example.test",), own_hosts=(HOST,), clock=lambda: NOW)
    portal = Portal(hub, store, origin=ORIGIN, web_root=ROOT / "dashboard" / "web", inspector=inspector, read_only=case.get("read_only", False), clock=lambda: NOW)
    servers = {"public": TestServer(public_app(portal)), "local": TestServer(portal.local_app(TOKEN))}
    for server in servers.values():
        await server.start_server()
    out = []
    try:
        async with aiohttp.ClientSession(auto_decompress=False, cookie_jar=aiohttp.DummyCookieJar()) as http:
            for step in case["steps"]:
                if "hub" in step:
                    hub.apply(step["hub"])
                    out.append({"hub": True})
                    continue
                headers = {"Host": HOST}
                if step.get("app", "public") == "public":
                    if step.get("origin", ORIGIN):
                        headers["Origin"] = step.get("origin", ORIGIN)
                    if step.get("cookie", True):
                        headers["Cookie"] = f"__Host-portal={LOGIN}"
                elif step.get("token", TOKEN) is not None:
                    headers["Authorization"] = f"Bearer {step.get('token', TOKEN)}"
                body = step.get("body")
                if body is not None:
                    headers["Content-Type"] = "application/json"
                server = servers[step.get("app", "public")]
                url = f"http://127.0.0.1:{server.port}{step['path']}"
                async with http.request(step["method"], url, data=None if body is None else body.encode(), headers=headers) as response:
                    raw = await response.read()
                    shown = sorted([k.decode("latin-1").lower(), v.decode("latin-1")] for k, v in response.raw_headers if k.decode("latin-1").lower() not in SKIPPED_HEADERS)
                    out.append({"status": response.status, "headers": shown, "body": raw.decode("utf-8", "replace"), "calls": hub.log})
                hub.log = []
    finally:
        for server in servers.values():
            await server.close()
        store.db.close()
        store_module.secrets.token_hex = secrets.token_hex
    return out


def dump(where):
    db = sqlite3.connect(where / "data" / "portal.db")
    try:
        return {
            table: [list(r) for r in db.execute(f"SELECT * FROM {table} ORDER BY rowid")]
            for table in ("chat_groups", "chat_group_members", "chat_thread_meta", "session_prs")
        }
    finally:
        db.close()


def main():
    mode = sys.argv[1]
    if mode == "dump":
        for index in range(int(sys.argv[3])):
            print(json.dumps(dump(case_dir(sys.argv[2], index))))
        return
    cases = json.loads(Path(sys.argv[2]).read_text())
    if mode == "setup":
        setup(cases, sys.argv[3])
        return
    for index, case in enumerate(cases):
        for i, line in enumerate(asyncio.run(run_case(case, case_dir(sys.argv[3], index)))):
            print(json.dumps({"case": index, "step": i, **line}))


if __name__ == "__main__":
    main()
