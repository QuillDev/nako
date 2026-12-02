"""Loopback-only API for local agents and gateway connections."""

from __future__ import annotations

import re
import secrets

from aiohttp import web

from .link import GATEWAY_PATH

MAX_BODY = 60 * 1024 * 1024
SESSION_ID = re.compile(r"^[\w.-]{1,120}$")
# Maximum tool result text returned by local transcript reads.
TOOL_RESULT_CHARS = 600


class LocalAPI:
    """Local routes bound to the owning portal and its hub state."""

    def spawn_pick(self, body):
        profile = self.store.meta("profile", "default")
        if body.get("profile", profile) != profile:
            raise ValueError("Switch Portal to the spawning profile first")
        preset = self.store.find_preset(body.get("preset"), profile)
        return {**preset["pick"], "presetId": preset["id"]}

    def local_app(self, token, link=None):
        """Starts chats for scripts on this machine (an agent handing work to a new thread), and
        is where the gateway dials in (`link`).

        Served on its own loopback port, never through the public origin, and every call
        carries the token from a 0600 file only this account can read.
        """
        expected = f"Bearer {token}".encode()

        @web.middleware
        async def guard(request, handler):
            if not secrets.compare_digest(request.headers.get("Authorization", "").encode(), expected):
                return web.json_response({"error": "bad token"}, status=401)
            try:
                return await handler(request)
            except ValueError as error:
                return web.json_response({"error": str(error)}, status=400)
            except ConnectionError:
                return web.json_response({"error": "Nako is offline right now"}, status=503)

        async def brief(request):
            body = await request.json()
            text = str(body.get("text") or "")
            if not text.strip():
                raise ValueError("Write something first")
            return body, text

        async def start(request):
            body, text = await brief(request)
            hub = await self._hub()
            pick = self.spawn_pick(body)
            started = await hub.create(
                text, model=pick, title=body.get("title") or None, cwd=body.get("cwd") or None, yolo=bool(body.get("yolo")), archived=bool(body.get("archived")), sender=body.get("from") or None
            )
            return web.json_response(started)

        async def send(request):
            # Same turn lock as a typed message: a busy thread queues or steers it.
            # `from`: the thread sending it (nako-spawn passes its own session), shown as that thread's message.
            body, text = await brief(request)
            hub, session = await self._target(self._session(request))
            return web.json_response(await hub.send(session, text, sender=body.get("from") or None))

        async def handoff(request):
            hub = await self._hub()
            return web.json_response(await hub.adopt(self._session(request)))

        async def read(request):
            """Where a chat stands, for an agent following it: running or not, any open question,
            its last few messages (?last=, default 4) as plain text, and with ?tools=N the last N
            tool calls among them with the start of each result. It reads with this machine's
            gateway down too (from the session store), and says so in `gateway`."""
            session = self._session(request)
            opened = await self.hub.open(session, True)
            last = max(1, min(int(request.query.get("last") or 4), 50))
            tools = max(0, min(int(request.query.get("tools") or 0), 50))
            rows = opened.get("messages") or []
            spoken = [i for i, m in enumerate(rows) if m.get("role") in ("user", "assistant") and (m.get("text") or "").strip()]
            window = spoken[-last:]
            calls = [m for m in rows[window[0] if window else 0 :] if m.get("role") == "tool"][-tools:] if tools else []
            return web.json_response(
                {
                    "session": request.match_info["session"],
                    "title": opened.get("title"),
                    "running": bool(opened.get("running")),
                    "status": opened.get("status"),
                    "requests": opened.get("requests") or [],
                    "gateway": opened.get("gateway", True),
                    "last_active": opened.get("last_active"),
                    "messages": [{"role": rows[i]["role"], "text": rows[i]["text"]} for i in window],
                    **({"tools": [{"name": m.get("name"), "context": m.get("context") or "", "result": (m.get("result") or "")[:TOOL_RESULT_CHARS]} for m in calls]} if tools else {}),
                }
            )

        async def stop(request):
            hub, session = await self._target(self._session(request))
            return web.json_response(await hub.interrupt(session))

        app = web.Application(client_max_size=MAX_BODY, middlewares=[guard])
        async def presets(request):
            profile = request.match_info["profile"]
            if request.method == "GET":
                return web.json_response(self.store.model_picks(profile)["presets"])
            body = await request.json()
            action = body.get("action")
            if action == "create":
                value = {"id": secrets.token_hex(16), "name": body.get("name"), "pick": body.get("pick")}
            elif action in ("edit", "remove"):
                value = self.store.find_preset(body.get("preset"), profile)
                if action == "remove":
                    return web.json_response(self.store.remove_model_preset(value["id"], profile)["presets"])
                if "pick" in body:
                    value["pick"] = {**value["pick"], **body["pick"]}
            else:
                raise ValueError("Choose create, edit or remove")
            value.update({k: body[k] for k in ("name", "icon", "instructions") if k in body})
            return web.json_response(self.store.put_model_preset(value, profile)["presets"])

        app.router.add_get("/profiles/{profile}/presets", presets)
        app.router.add_post("/profiles/{profile}/presets", presets)
        app.router.add_post("/sessions", start)
        app.router.add_get("/sessions/{session}", read)
        app.router.add_post("/sessions/{session}/messages", send)
        app.router.add_post("/sessions/{session}/stop", stop)
        app.router.add_post("/sessions/{session}/handoff", handoff)
        app.router.add_post("/sessions/{session}/group", self.set_group)
        app.router.add_post("/sessions/{session}/meta", self.set_thread_meta)
        app.router.add_get("/sessions/{session}/prs", self.local_session_prs)
        app.router.add_post("/sessions/{session}/prs", self.local_attach_pr)
        app.router.add_delete("/sessions/{session}/prs/{owner}/{repo}/{number}", self.local_detach_pr)
        app.router.add_get("/groups", self.groups)
        app.router.add_post("/groups", self.create_group)
        app.router.add_get("/groups/{group}", self.group_overview)
        app.router.add_get("/groups/{group}/overview", self.group_overview)
        app.router.add_post("/groups/{group}/spawn", self.group_spawn)
        app.router.add_post("/groups/{group}/broadcast", self.group_broadcast)
        app.router.add_post("/groups/{group}/archive-idle", self.group_archive_idle)
        app.router.add_post("/groups/{group}", self.update_group)
        app.router.add_post("/groups/{group}/remove", self.delete_group)
        if link is not None:
            app.router.add_get(GATEWAY_PATH, link.handle)
        return app

