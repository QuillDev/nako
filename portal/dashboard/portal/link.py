"""The link between the portal's server and the Hermes gateway.

The server runs on its own and stays up; the gateway dials in over one WebSocket on the
loopback port, the way a bot connects to Discord. Either side can call the other's methods:
the server asks the gateway about chats and hands it messages (the hub's `backend`), and the
gateway tells the hub what happens in a thread (a turn starting, a reply, a question).

While no gateway is connected, every backend call raises ConnectionError, which the web
server answers with "Nako is offline", except reading a chat: that comes from the session
store itself (`offline.Offline`), so what a chat did can still be read with its gateway down.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import secrets
from pathlib import Path

from aiohttp import ClientError, WSMsgType, web

log = logging.getLogger("hermes.portal")

GATEWAY_PATH = "/gateway"
# The agents that can dial in, by their `?backend=` name; no name is the Python gateway.
BACKENDS = ("python", "bun")
DEFAULT_BACKEND = "python"
# A message can carry 25 MiB of files, base64-encoded.
MAX_FRAME = 80 * 1024 * 1024
CALL_TIMEOUT = 180
HEARTBEAT = 20
# The hub's backend, as calls over the link. These block (the hub runs them in a thread).
BACKEND_SYNC = (
    "agent_errors",
    "turn_timings",
    "turn_timeline",
    "search_sessions",
    "sessions",
    "outside_sessions",
    "archived_sessions",
    "thread",
    "chat_of",
    "title_of",
    "session_of",
    "set_title",
    "set_archived",
    "is_archived",
    "set_pinned",
    "set_yolo",
    "commands",
    "processes",
    "process_log",
    "sign_off",
    "sign_off_models",
    "sign_off_model",
    "set_sign_off_model",
    "profiles",
    "use_profile",
    "models",
    "model",
    "usage",
    "use_reset",
    "secrets",
    "secret",
    "set_secret",
    "remove_secret",
    "providers",
    "set_provider_key",
    "remove_provider_key",
    "start_provider_signin",
    "provider_signin",
    "start_account_signin",
    "finish_account_signin",
    "account_signin",
    "cancel_account_signin",
    "remove_account",
    "mcp_servers",
    "mcp_catalog",
    "mcp_install",
    "mcp_add",
    "mcp_set_enabled",
    "mcp_remove",
    "mcp_test",
    "mcp_set_tools",
    "mcp_start_signin",
    "mcp_signin",
    "mcp_cancel_signin",
    "mcp_oauth_callback",
    "model_options",
    "set_model_options",
    "session_model",
    "votes",
    "chat_votes",
    "set_vote",
)
# These are awaited.
# Calls only some backends answer; the others leave them out.
OPTIONAL_SYNC = ("agent_errors", "turn_timings", "turn_timeline", "votes", "chat_votes", "set_vote")
BACKEND_ASYNC = ("restart_work", "restart_thread", "gateway_handoff", "new_thread", "adopt", "inbound", "resolve", "set_session_model")
# Reads the server answers itself from the session store while no gateway is connected.
OFFLINE_READS = ("thread", "chat_of", "title_of", "search_sessions")
# What the gateway tells the hub.
HUB_CALLS = ("turn_started", "turn_finished", "outgoing", "ask", "tool", "message_steered", "sync_turns", "outside", "sessions_changed", "secrets_changed", "providers_changed", "mcp_changed")


def _error(frame):
    kind = {"value": ValueError, "connection": ConnectionError}.get(frame.get("type"), RuntimeError)
    return kind(str(frame.get("error") or "the other side failed"))


def encode_files(files):
    return [{**f, "data": base64.b64encode(f["data"]).decode()} for f in files]


def decode_files(files):
    return [{**f, "data": base64.b64decode(f["data"])} for f in files]


class Peer:
    """One open link: calls the other side's methods and answers its calls, until it closes."""

    def __init__(self, ws, methods, authorize=None):
        self.ws = ws
        self.methods = methods
        self.authorize = authorize
        self.pending = {}
        self.tasks = set()
        self.lock = asyncio.Lock()

    async def _write(self, frame):
        async with self.lock:
            await self._authorized()
            await self.ws.send_str(json.dumps(frame, default=str))

    async def _authorized(self):
        if self.authorize is not None and not await self.authorize():
            await self.ws.close(code=1008, message=b"Machine revoked")
            raise ConnectionError("machine revoked")

    async def call(self, method, *args, timeout=CALL_TIMEOUT):
        cid = secrets.token_hex(8)
        future = asyncio.get_running_loop().create_future()
        self.pending[cid] = future
        try:
            try:
                await self._write({"id": cid, "call": method, "args": list(args)})
            except Exception as error:
                raise ConnectionError("the link closed") from error
            return await asyncio.wait_for(future, timeout)
        finally:
            self.pending.pop(cid, None)

    async def run(self):
        try:
            async for message in self.ws:
                await self._authorized()
                if message.type != WSMsgType.TEXT:
                    continue
                try:
                    frame = json.loads(message.data)
                except ValueError:
                    continue
                if not isinstance(frame, dict):
                    continue
                if "call" in frame:
                    task = asyncio.get_running_loop().create_task(self._answer(frame))
                    self.tasks.add(task)
                    task.add_done_callback(self.tasks.discard)
                    continue
                future = self.pending.get(frame.get("id"))
                if future is None or future.done():
                    continue
                if "error" in frame:
                    future.set_exception(_error(frame))
                else:
                    future.set_result(frame.get("result"))
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("the link closed"))
            for task in list(self.tasks):
                task.cancel()

    async def _answer(self, frame):
        method = self.methods.get(str(frame["call"]))
        try:
            await self._authorized()
            if method is None:
                raise ValueError(f"no such call: {frame['call']}")
            reply = {"id": frame.get("id"), "result": await method(*(frame.get("args") or []))}
        except asyncio.CancelledError:
            raise
        except Exception as error:
            kind = "value" if isinstance(error, ValueError) else "connection" if isinstance(error, ConnectionError) else "other"
            if kind == "other":
                log.exception("portal: link call %s failed", frame.get("call"))
            reply = {"id": frame.get("id"), "error": str(error), "type": kind}
        try:
            await self._write(reply)
        except Exception:
            log.debug("portal: couldn't answer over a closed link", exc_info=True)


class GatewayLink:
    """The server's end of the link, and the hub's backend.

    More than one agent can dial in at once, each naming itself with `?backend=` (no name is
    the Python gateway). The hub's calls go to the active one, the owner's pick (kept in the
    store) while it's connected, else whichever is. Every connected agent's hub calls arrive,
    so a turn started on one still finishes after a switch.

    `code` names the server's own code and settings. A Python gateway running different code
    is told to start a fresh server (409) and this one shuts down via `on_stale`, so a plugin
    update reaches the server on the next gateway restart, while a plain restart leaves it
    running. Other backends don't share the plugin's code and never restart the server.
    `on_change(connected)` runs each time the hub's backend connects, moves or goes away."""

    def __init__(self, code, *, store=None, default_home=None, on_change=None, on_stale=None):
        self.code = code
        self.store = store
        self.default_home = Path(default_home) if default_home is not None else None
        self.on_change = on_change
        self.on_stale = on_stale
        self.peers = {}
        self.builds = {}
        self.homes = {}
        self.active = (store.meta("backend", DEFAULT_BACKEND) if store is not None else DEFAULT_BACKEND)
        if self.active not in BACKENDS:
            self.active = DEFAULT_BACKEND
        self.hub = None
        self.loop = None
        # `offline.Offline` (or anything with its read calls): chats read with no gateway here.
        self.offline = None

    @property
    def active_home(self):
        """The active backend's home directory (for direct read-only state.db readers), or the default home."""
        name = self.routed or self.active
        return self.homes.get(name) or self.default_home

    def serve(self, hub):
        self.hub = hub
        hub.backend = self
        hub.connected = False
        return self

    def _methods(self):
        hub = self.hub

        async def sessions_changed():
            await hub.broadcast({"kind": "sessions.changed"})

        methods = {name: getattr(hub, name) for name in HUB_CALLS if name != "sessions_changed"}
        methods["sessions_changed"] = sessions_changed
        return methods

    @property
    def routed(self):
        """The backend the hub's calls go to now, or None with nothing connected."""
        if self.active in self.peers:
            return self.active
        return next((name for name in BACKENDS if name in self.peers), None)

    @property
    def peer(self):
        routed = self.routed
        return self.peers.get(routed) if routed else None

    @property
    def connected(self):
        return self.peer is not None

    def backend_state(self):
        return {
            "active": self.routed or self.active,
            "backends": [{"id": name, "connected": name in self.peers, **(self.builds.get(name) or {})} for name in BACKENDS],
        }

    async def set_active_backend(self, name):
        """Send the hub's calls to another connected backend, and tell every app to reload."""
        if name not in BACKENDS:
            raise ValueError(f"unknown backend: {name}")
        if name not in self.peers:
            raise ValueError(f"{name} isn't connected")
        before = self.routed
        self.active = name
        if self.store is not None:
            self.store.set_meta("backend", name)
        await self._rerouted(before, alive=True)
        return self.backend_state()

    async def _rerouted(self, before, *, alive):
        """Tell the hub when its backend moved; `alive` says the one it left still runs."""
        now = self.routed
        self.hub.hermes_build = self.builds.get(now) if now else None
        if now != before:
            if before is not None and not alive:
                await self._changed(False)
            if now is not None:
                self.hub.inboxes = None
                await self._changed(True)
        await self.hub.broadcast({"kind": "backend.changed", **self.backend_state()})
        if now != before and now is not None:
            await self.hub.broadcast({"kind": "sessions.changed"})

    async def handle(self, request):
        """GET /gateway on the loopback app, behind its token check."""
        name = request.query.get("backend") or DEFAULT_BACKEND
        if name not in BACKENDS:
            return web.json_response({"error": f"unknown backend: {name}"}, status=400)
        if name == DEFAULT_BACKEND and request.query.get("code") != self.code:
            log.info("portal: a gateway with other code connected; handing over to a fresh server")
            if self.on_stale is not None:
                asyncio.get_running_loop().call_later(0.2, self.on_stale)
            return web.json_response({"error": "restart", "code": self.code}, status=409)
        self.loop = asyncio.get_running_loop()
        ws = web.WebSocketResponse(heartbeat=HEARTBEAT, max_msg_size=MAX_FRAME)
        await ws.prepare(request)
        async def release_queued(version):
            build = self.builds.get(name)
            if self.peers.get(name) is not peer or build is None:
                return
            if isinstance(version, str) and version:
                build["queued"] = version
            elif isinstance(version, dict) and isinstance(version.get("retiring"), list):
                build.update(version=version["version"], build=version["build"], retiring=version["retiring"])
                build.pop("queued", None)
            else:
                return
            if self.routed == name:
                self.hub.hermes_build = build
                await self.hub.broadcast({"kind": "agent.build", "hermes": build})

        peer = Peer(ws, {**self._methods(), "release_queued": release_queued})
        before = self.routed
        old = self.peers.get(name)
        self.peers[name] = peer
        version, build = request.query.get("hermes_version"), request.query.get("hermes_build")
        self.builds[name] = {"version": version, "build": build} if version and build else None
        raw_home = (request.query.get("home") or "").strip()
        if raw_home:
            self.homes[name] = Path(raw_home)
        if old is not None:
            await old.ws.close()
        log.info("portal: %s backend connected", name)
        # The same backend dialling again is a reconnect: the hub hears it connected again.
        changed = self.loop.create_task(self._rerouted(None if old is not None and before == name else before, alive=True))
        try:
            await peer.run()
        finally:
            changed.cancel()
            if self.peers.get(name) is peer:
                before = self.routed
                del self.peers[name]
                self.builds.pop(name, None)
                log.info("portal: %s backend went away", name)
                # The HTTP handler may be cancelled as its socket closes. Finish notifying
                # subscribers even when a concurrent broadcast has to yield to senders.
                await asyncio.shield(self._rerouted(before, alive=before != name))
        return ws

    async def _changed(self, connected):
        if self.on_change is not None:
            try:
                await self.on_change(connected)
            except Exception:
                log.exception("portal: handling the gateway %s failed", "connecting" if connected else "leaving")

    def _offline(self, method):
        if self.offline is not None and method in OFFLINE_READS:
            return getattr(self.offline, method)
        return None

    async def call(self, method, *args):
        peer = self.peer
        if peer is None:
            read = self._offline(method)
            if read is not None:
                return await asyncio.to_thread(read, *args)
            raise ConnectionError("Nako is offline")
        return await peer.call(method, *args)

    def call_sync(self, method, *args):
        """A backend call from one of the hub's worker threads."""
        loop = self.loop
        if loop is None or self.peer is None:
            read = self._offline(method)
            if read is not None:
                return read(*args)
            raise ConnectionError("Nako is offline")
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            raise RuntimeError(f"backend.{method} blocks; call it from a thread")
        return asyncio.run_coroutine_threadsafe(self.call(method, *args), loop).result(CALL_TIMEOUT + 5)

    def __getattr__(self, name):
        if name in BACKEND_SYNC:
            return lambda *args: self.call_sync(name, *args)
        if name in BACKEND_ASYNC:
            return lambda *args: self.call(name, *args)
        raise AttributeError(name)

    async def inbound(self, chat, text, files, client_id=None, sender=None):
        if sender is not None:
            return await self.call("inbound", chat, text, encode_files(files), client_id, sender)
        if client_id is not None:
            return await self.call("inbound", chat, text, encode_files(files), client_id)
        return await self.call("inbound", chat, text, encode_files(files))


class GatewayClient:
    """The gateway's end: dials the server, answers its backend calls, and passes the hub what
    happens in portal threads. Reconnects for as long as it runs; `on_missing` runs when nothing
    listens (start the server), `on_stale` when the server runs other code (start a new one)."""

    RETRY = 1.0

    def __init__(self, url, token, code, backend, *, hermes_build=None, on_missing=None, on_stale=None):
        self.url = url
        self.token = token
        self.backend = backend
        self.params = {"code": code}
        if hermes_build:
            self.params.update(hermes_version=hermes_build["version"], hermes_build=hermes_build["build"])
        self.on_missing = on_missing
        self.on_stale = on_stale
        self.peer = None
        self.connected_event = asyncio.Event()
        self._tasks = set()

    def _methods(self):
        methods = {}
        for name in BACKEND_SYNC:
            if name in OPTIONAL_SYNC and not hasattr(self.backend, name):
                continue
            fn = getattr(self.backend, name)

            async def run(*args, _fn=fn):
                return await asyncio.to_thread(_fn, *args)

            methods[name] = run
        for name in BACKEND_ASYNC:
            if name == "gateway_handoff" and not hasattr(self.backend, name):
                continue
            methods[name] = getattr(self.backend, name)

        async def inbound(chat, text, files, client_id=None, sender=None):
            if sender is not None:
                return await self.backend.inbound(chat, text, decode_files(files), client_id, sender)
            if client_id is not None:
                return await self.backend.inbound(chat, text, decode_files(files), client_id)
            return await self.backend.inbound(chat, text, decode_files(files))

        methods["inbound"] = inbound
        return methods

    async def run(self, http):
        while True:
            try:
                ws = await http.ws_connect(
                    self.url,
                    params=self.params,
                    headers={"Authorization": f"Bearer {self.token}"},
                    heartbeat=HEARTBEAT,
                    max_msg_size=MAX_FRAME,
                )
            except (ClientError, OSError, TimeoutError) as error:
                status = getattr(error, "status", None)
                if status == 409:
                    if self.on_stale is not None:
                        await self.on_stale()
                elif status is None and self.on_missing is not None:
                    await self.on_missing()
                else:
                    log.warning("portal: the server refused the gateway (%s)", error)
                await asyncio.sleep(self.RETRY)
                continue
            peer = Peer(ws, self._methods())
            self.peer = peer
            self.connected_event.set()
            log.info("portal: connected to the portal server")
            try:
                await peer.run()
            finally:
                self.peer = None
                self.connected_event.clear()
                # Stopping (the gateway shutting down) closes the link, so the server knows at once.
                await ws.close()
            log.info("portal: lost the portal server; reconnecting")
            await asyncio.sleep(self.RETRY)

    async def call(self, method, *args):
        peer = self.peer
        if peer is None:
            raise ConnectionError("the portal server isn't connected")
        return await peer.call(method, *args)

    def tell(self, method, *args):
        """Tell the hub something and move on; nothing waits for the answer."""
        task = asyncio.get_running_loop().create_task(self.call(method, *args))
        self._tasks.add(task)
        task.add_done_callback(self._done)
        return task

    def _done(self, task):
        self._tasks.discard(task)
        _quiet(task)


def _quiet(task):
    if task.cancelled():
        return
    error = task.exception()
    if error is not None and not isinstance(error, ConnectionError):
        log.warning("portal: telling the hub failed: %s", error)
