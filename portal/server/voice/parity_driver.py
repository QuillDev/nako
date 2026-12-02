"""Runs voice parity cases through the real Python voice.py and prints one JSON line per case.

python -I parity_driver.py run <cases.json> <root>

Each case gets its own Store at <root>/<index>/portal.db, clips under <root>/<index>/voice, and a
loopback server playing the case's recorded provider replies in order. A line holds each op's result
(or error), the requests the server got, the store's meta rows and the clip files. voice.test.ts
runs the same cases through voice.ts and compares the lines as text.
"""

import asyncio
import json
import sqlite3
import sys
import uuid
from pathlib import Path

from aiohttp import ClientSession, web

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dashboard"))
from portal import voice
from portal.store import Store


class Ids:
    """uuid.uuid4 with predictable hex: the first 12 digits count up."""

    def __init__(self):
        self.calls = 0

    def uuid4(self):
        self.calls += 1
        return uuid.UUID(f"{self.calls:012x}" + "0" * 20)


async def replay(case):
    """A loopback provider: answers each request with the next recorded reply and keeps what it got."""
    replies = list(case.get("responses", []))
    got = []

    async def handle(request):
        body = await request.read()
        got.append({
            "method": request.method,
            "path": request.raw_path,
            "key": request.headers.get("xi-api-key"),
            "type": request.headers.get("Content-Type"),
            "body": body.decode("latin-1"),
        })
        reply = replies.pop(0) if replies else {"status": 599, "type": "text/plain", "body": "no reply left"}
        return web.Response(status=reply["status"], body=reply["body"].encode("latin-1"), headers={"Content-Type": reply["type"]})

    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", handle)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    return runner, f"http://127.0.0.1:{port}", got


def outcome(op, error):
    if isinstance(error, ValueError):
        return {"error": ["ValueError", str(error)]}
    if op == "clip_path" and isinstance(error, LookupError):
        return {"error": ["LookupError"]}
    return {"error": ["crash"]}


async def run_case(case, root):
    root.mkdir(parents=True, exist_ok=True)
    store = Store(root / "portal.db")
    for key, value in case.get("seed", []):
        store.set_meta(key, value)
    clips = root / "voice"
    for name, text in case.get("clips", {}).items():
        clips.mkdir(parents=True, exist_ok=True)
        (clips / name).write_text(text)
    runner, base, got = await replay(case)
    ids = Ids()
    original_base, original_uuid4 = voice.ElevenLabs.base, voice.uuid.uuid4
    voice.ElevenLabs.base = base
    voice.uuid.uuid4 = ids.uuid4
    secrets = case.get("secrets", {})

    async def secret_of(name):
        return secrets.get(name)

    results = []
    last_clip = None
    try:
        async with ClientSession() as http:
            spoken = voice.Voice(store, clips)
            spoken.http = http
            for step in case["ops"]:
                op, args = step["op"], [last_clip if a == "$last" else a for a in step.get("args", [])]
                try:
                    if op in ("options", "speak"):
                        value = await getattr(spoken, op)(*args, secret_of)
                        if op == "speak":
                            last_clip = value[0]
                    elif op in ("speakable", "pieces", "words"):
                        value = getattr(voice, op)(*args)
                    elif op == "kinds":
                        value = voice.kinds()
                    elif op == "clip_path":
                        value = str(spoken.clip_path(*args).relative_to(root))
                    else:
                        value = getattr(spoken, op)(*args)
                    results.append({"ok": value})
                except Exception as error:  # noqa: BLE001 - the error kind and message are what's compared
                    results.append(outcome(op, error))
    finally:
        voice.ElevenLabs.base, voice.uuid.uuid4 = original_base, original_uuid4
        await runner.cleanup()
        store.db.close()
    db = sqlite3.connect(root / "portal.db")
    meta = [list(r) for r in db.execute("SELECT key, value FROM meta ORDER BY key")]
    db.close()
    files = {p.name: p.read_bytes().decode("latin-1") for p in sorted(clips.iterdir())} if clips.exists() else {}
    return {"results": results, "requests": got, "meta": meta, "clips": files}


async def main():
    cases = json.loads(Path(sys.argv[2]).read_text())
    root = Path(sys.argv[3])
    for i, case in enumerate(cases):
        line = await run_case(case, root / str(i))
        sys.stdout.write(json.dumps(line) + "\n")


if __name__ == "__main__":
    asyncio.run(main())
