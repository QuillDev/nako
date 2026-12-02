"""Runs hub scenarios through the real Python Hub and prints one JSON line per scenario.

    portal/.venv/bin/python -I driver.py <scenarios.json>

A scenario is a list of steps against one Hub with fake browser sockets and a fake backend
(hub_driver.ts runs the same steps through the port). After each step every task the hub spawned
is drained, so both sides compare at the same points. Out: every frame each socket got, as the
text it was sent, every backend call, every alert, and the hub's state after each step.
"""

import asyncio
import inspect
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "dashboard"))

from portal import hub as hub_module  # noqa: E402
from portal.hub import Hub  # noqa: E402


class Client:
    """A browser socket. `broken` raises on send; `stuck` never finishes one."""

    def __init__(self, name, frames, mode):
        self.name = name
        self.frames = frames
        self.mode = mode

    async def send_text(self, raw):
        if self.mode == "broken":
            raise ConnectionResetError("gone")
        if self.mode == "stuck":
            await asyncio.sleep(3600)
        await asyncio.sleep(0)
        self.frames.append(raw)


class Backend:
    """The gateway as a script: canned answers per call, every call recorded."""

    def __init__(self, calls, archived, world):
        self.calls = calls
        self.archived = archived
        self.world = world

    def is_archived(self, session):
        self.calls.append(["is_archived", session])
        return self.archived.get(session, False)

    def sessions(self):
        self.calls.append(["sessions"])
        return json.loads(json.dumps(self.world.get("sessions", [])))

    def archived_sessions(self):
        self.calls.append(["archived_sessions"])
        return json.loads(json.dumps(self.world.get("archived_sessions", [])))

    def search_sessions(self, query):
        self.calls.append(["search_sessions", query])
        return [{"id": "found", "query": query}]

    def thread(self, session, cache=True):
        self.calls.append(["thread", session] + ([] if cache else [cache]))
        return json.loads(json.dumps(self.world.get("threads", {}).get(session)))

    def chat_of(self, session):
        self.calls.append(["chat_of", session])
        return self.world.get("chats", {}).get(session)

    def set_archived(self, session, archived):
        self.calls.append(["set_archived", session, archived])

    def set_title(self, session, title):
        self.calls.append(["set_title", session, title])
        self.world.setdefault("threads", {}).get(session, {})["title"] = title

    def set_pinned(self, session, pinned):
        self.calls.append(["set_pinned", session, pinned])

    def set_yolo(self, chat):
        self.calls.append(["set_yolo", chat])

    def title_of(self, session):
        self.calls.append(["title_of", session])
        return self.world.get("titles_of", {}).get(session)

    def session_of(self, chat):
        self.calls.append(["session_of", chat])
        return self.world.get("sessions_of", {}).get(chat)

    def commands(self):
        self.calls.append(["commands"])
        return [{"name": "/status"}]

    def processes(self, session):
        self.calls.append(["processes", session])
        return json.loads(json.dumps(self.world.get("processes", [])))

    def process_log(self, session, proc_id, lines):
        self.calls.append(["process_log", session, proc_id, lines])
        return {"lines": ["x"], "total_chars": 1}

    def sign_off(self, reply):
        self.calls.append(["sign_off", reply])
        if self.world.get("sign_off_error"):
            raise RuntimeError("no model")
        return self.world.get("sign_off")

    def models(self):
        self.calls.append(["models"])
        return [{"provider": "acme", "models": ["m1"]}]

    def session_model(self, session):
        self.calls.append(["session_model", session])
        return self.world.get("session_model")

    async def set_session_model(self, session, body):
        self.calls.append(["set_session_model", session, body])
        return self.world.get("set_model_result", {})

    async def new_thread(self, chat, title, cwd=None):
        self.calls.append(["new_thread", chat, title] + ([] if cwd is None else [cwd]))
        session = "new-" + chat
        self.world.setdefault("chats", {})[session] = chat
        return session

    async def adopt(self, chat, session):
        self.calls.append(["adopt", chat, session])
        return "adopted-" + session

    async def inbound(self, chat, text, files, client_id=None, sender=None):
        shown = [[f["filename"], len(f["data"])] for f in files]
        self.calls.append(["inbound", chat, text, shown] + ([] if client_id is None and sender is None else [client_id]) + ([] if sender is None else [sender]))
        acks = self.world.get("acks", [])
        return acks.pop(0) if acks else None


    async def resolve(self, request, result):
        self.calls.append(["resolve", request, result])

    def __getattr__(self, name):
        """Any other call (secrets, providers, MCP): recorded, answered from world["answers"]."""
        if name.startswith("_"):
            raise AttributeError(name)

        def call(*args):
            self.calls.append([name, *args])
            return json.loads(json.dumps(self.world.get("answers", {}).get(name)))

        return call


class Clock:
    """time.time() and time.monotonic() as the scenario sets them."""

    def __init__(self):
        self.now = 1764633600.5
        self.mono = 1000.0

    def time(self):
        return self.now

    def monotonic(self):
        return self.mono


class Ids:
    def __init__(self):
        self.n = 0

    def uuid4(self):
        self.n += 1
        return type("U", (), {"hex": f"{self.n:032x}"})()


async def inline(fn, *args):
    """asyncio.to_thread without the thread: the call runs, then the caller yields once. With real
    threads two calls gathered together land in either order; this keeps the order they started."""
    result = fn(*args)
    await asyncio.sleep(0)
    return result


async def drain(hub):
    for _ in range(50):
        await asyncio.sleep(0)
        if hub._tasks:
            await asyncio.gather(*list(hub._tasks), return_exceptions=True)
        else:
            break


def state(hub, names):
    return {
        "clients": sorted(names[c] for c in hub.clients),
        "subscribers": {s: sorted(names[c] for c in w) for s, w in sorted(hub.subscribers.items())},
        "viewing": {names[c]: s for c, s in sorted(hub.viewing.items(), key=lambda kv: names[kv[0]])},
        "looking": sorted(names[c] for c in hub.looking),
        "status": hub.status,
        "unread": sorted(hub.unread),
        "sticker": hub.sticker(),
        "status_frames": hub.status_frames(),
        "seen": {s: hub.seen(s) for s in sorted(set(hub.status) | set(hub.viewing.values()))},
        "titles": hub.titles,
        "running": sorted(hub.running),
        "queued": hub.queued,
        "progress": {s: {"messages": list(p["messages"].items()), "tools": list(p["tools"].items())} for s, p in sorted(hub.progress.items())},
        "turn_sessions": {c: list(v) for c, v in sorted(hub._turn_sessions.items())},
        "command_turns": sorted(hub._command_turns),
        "last_text": hub.last_text,
        "inboxes": None if hub.inboxes is None else sorted(hub.inboxes),
    }


async def run(scenario):
    hub_module.SEND_TIMEOUT = scenario.get("send_timeout", 0.05)
    hub_module.MIRROR_SETTLE = 0
    clock = Clock()
    hub_module.time = clock
    hub_module.uuid = Ids()
    hub_module.asyncio.to_thread = inline
    calls, alerts, frames, archived = [], [], {}, dict(scenario.get("archived", {}))
    hub = Hub(Backend(calls, archived, scenario.get("world", {})), alert=lambda s, t, x: alerts.append([s, t, x]))
    clients, names, states, errors, results = {}, {}, [], [], []
    for name, value in scenario.get("hub", {}).items():
        if name == "progress":
            value = {s: {"messages": dict(p["messages"]), "tools": dict(p["tools"])} for s, p in value.items()}
        if name == "turn_sessions":
            name, value = "_turn_sessions", {c: tuple(v) for c, v in value.items()}
        if name == "command_turns":
            name, value = "_command_turns", set(value)
        setattr(hub, name, set(value) if name in ("running", "unread", "inboxes") and value is not None else value)
    for session, status in scenario.get("statuses", {}).items():
        hub.status[session] = status
    for step in scenario["steps"]:
        op = step["op"]
        try:
            if op == "join":
                client = Client(step["client"], frames.setdefault(step["client"], []), step.get("mode"))
                clients[step["client"]], names[client] = client, step["client"]
                hub.join(client)
            elif op == "leave":
                hub.leave(clients[step["client"]])
            elif op == "watch":
                hub.watch(clients[step["client"]], step["session"])
            elif op == "look":
                hub.look(clients[step["client"]], step["looking"])
            elif op == "status":
                await hub._set_status(step["session"], step["status"], archived=step.get("archived"))
            elif op == "broadcast":
                await hub.broadcast(step["frame"])
            elif op == "notify":
                hub.notify(step["session"], step["title"], step["text"])
            elif op == "archive":
                archived[step["session"]] = step["archived"]
            elif op == "call":
                method = re.sub(r"(?<!^)(?=[A-Z])", "_", step["method"]).lower()
                args = step.get("args", [])
                if step.get("files"):
                    args = [args[0], args[1], [{"filename": n, "data": b"x" * size} for n, size in step["files"]], *args[2:]]
                result = getattr(hub, method)(*args)
                results.append(await result if inspect.isawaitable(result) else result)
            elif op == "gather":
                async def one(call):
                    method = re.sub(r"(?<!^)(?=[A-Z])", "_", call["method"]).lower()
                    result = getattr(hub, method)(*call.get("args", []))
                    return await result if inspect.isawaitable(result) else result

                results.append(list(await asyncio.gather(*(one(c) for c in step["calls"]))))
            elif op == "tick":
                clock.mono += step["seconds"]
                clock.now += step["seconds"]
            elif op == "world":
                hub.backend.world[step["key"]] = step["value"]
            elif op == "set":
                setattr(hub, re.sub(r"(?<!^)(?=[A-Z])", "_", step["name"]).lower(), step["value"])
            else:
                raise ValueError(f"unknown step {op}")
        except ValueError as error:
            errors.append([op, "ValueError", str(error)])
        except Exception:  # noqa: BLE001 - any other failure is a failed request either way
            errors.append([op, "crash", ""])
        await drain(hub)
        states.append(state(hub, names))
    return {"frames": frames, "calls": calls, "alerts": alerts, "states": states, "errors": errors, "results": results}


def main():
    scenarios = json.loads(Path(sys.argv[1]).read_text())
    for scenario in scenarios:
        print(json.dumps(asyncio.run(run(scenario))))


main()
