"""Test gateway client for the portal link, independent of the Python server."""

import asyncio
import base64
import json
import logging
import secrets

from aiohttp import ClientError, WSMsgType

log = logging.getLogger(__name__)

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
