"""Runs hub scenarios through the real Python Hub and prints one JSON line per scenario.

    portal/.venv/bin/python -I driver.py <scenarios.json>

A scenario is a list of steps against one Hub with fake browser sockets and a fake backend
(hub_driver.ts runs the same steps through the port). After each step every task the hub spawned
is drained, so both sides compare at the same points. Out: every frame each socket got, as the
text it was sent, every backend call, every alert, and the hub's state after each step.
"""

import asyncio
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
        "inboxes": None if hub.inboxes is None else sorted(hub.inboxes),
    }


async def run(scenario):
    hub_module.SEND_TIMEOUT = scenario.get("send_timeout", 0.05)
    calls, alerts, frames, archived = [], [], {}, dict(scenario.get("archived", {}))
    hub = Hub(Backend(calls, archived, scenario.get("world", {})), alert=lambda s, t, x: alerts.append([s, t, x]))
    clients, names, states, errors, results = {}, {}, [], [], []
    for name, value in scenario.get("hub", {}).items():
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
                results.append(await getattr(hub, method)(*step.get("args", [])))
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
