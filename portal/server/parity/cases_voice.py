"""Voice clip serving, including the cache validators and ranges used by audio players."""

import asyncio
import hashlib
import re
import json
import os

from harness import Store

CLIPS = "/api/voice/clips/"
CLIP = "a" * 64
AUDIO = b"ID3\x00example audio"
MTIME_NS = 1_700_000_000_123_456_789


async def clips(h):
    for side in h.sides:
        clips = side.data / "voice"
        clips.mkdir(exist_ok=True)
        for name in (CLIP, CLIP[:-1], CLIP + "a", CLIP.upper(), CLIP + "\n"):
            file = clips / f"{name}.mp3"
            file.write_bytes(AUDIO)
            os.utime(file, ns=(MTIME_NS, MTIME_NS))

    path = CLIPS + CLIP
    await h.same("voice clip bytes and cache headers", "GET", path, headers=h.headers())
    etag = f'"{MTIME_NS:x}-{len(AUDIO):x}"'
    for name, extra in (
        ("closed range", {"Range": "bytes=1-3"}),
        ("suffix range", {"Range": "bytes=-3"}),
        ("open range", {"Range": "bytes=3-"}),
        ("whole file range", {"Range": "bytes=0-999"}),
        ("zero suffix range", {"Range": "bytes=-0"}),
        ("range starts on last byte", {"Range": "bytes=16-"}),
        ("range starts at EOF", {"Range": "bytes=17-"}),
        ("range starts past EOF", {"Range": "bytes=18-"}),
        ("reversed range", {"Range": "bytes=4-3"}),
        ("multiple ranges", {"Range": "bytes=1-3,5-7"}),
        ("other range unit", {"Range": "items=1-3"}),
        ("matching If-None-Match", {"If-None-Match": etag}),
        ("weak matching If-None-Match", {"If-None-Match": f"W/{etag}"}),
        ("matching If-Match", {"If-Match": etag}),
        ("weak matching If-Match", {"If-Match": f"W/{etag}"}),
        ("different If-Match", {"If-Match": '"other"'}),
        ("If-Modified-Since before precise mtime", {"If-Modified-Since": "Tue, 14 Nov 2023 22:13:20 GMT"}),
        ("If-Modified-Since after precise mtime", {"If-Modified-Since": "Tue, 14 Nov 2023 22:13:21 GMT"}),
        ("If-Unmodified-Since before precise mtime", {"If-Unmodified-Since": "Tue, 14 Nov 2023 22:13:20 GMT"}),
        ("range with stale If-Range date", {"Range": "bytes=1-3", "If-Range": "Tue, 14 Nov 2023 22:13:20 GMT"}),
        ("range with fresh If-Range date", {"Range": "bytes=1-3", "If-Range": "Tue, 14 Nov 2023 22:13:21 GMT"}),
        ("range with nonmatching If-Range tag", {"Range": "bytes=1-3", "If-Range": '"other"'}),
    ):
        await h.same(f"voice clip {name}", "GET", path, headers=h.headers(extra=extra))
    await h.same("voice clip HEAD", "HEAD", path, headers=h.headers())
    for method in ("GET", "HEAD"):
        await h.same(f"voice clip {method} signed out", method, path, headers=h.headers(cookie=False))
        await h.same(f"voice clip {method} unknown login", method, path, headers=h.headers(
            cookie=False, extra={"Cookie": "__Host-portal=unknown"},
        ))
        await h.same(f"voice clip {method} cross-origin read", method, path, headers=h.headers(
            origin="https://elsewhere.example.test",
        ))
        for name, clip in (
            ("unknown clip", "b" * 64), ("short id", CLIP[:-1]), ("long id", CLIP + "a"),
            ("uppercase id", CLIP.upper()), ("final newline", CLIP + "%0A"),
            ("encoded slash", CLIP + "%2Fother"),
        ):
            await h.same(f"voice clip {method} {name}", method, CLIPS + clip, headers=h.headers())


async def settings_and_cached_speech(h):
    """Exercise native settings and forwarded speech without a live provider request."""
    base = "/api/voice"
    provider = {"id": "example", "kind": "elevenlabs", "secret": "EXAMPLE_VOICE_KEY",
                "model": "example-model", "voice": "example-voice", "voice_name": "Example"}
    marker = "synthetic-never-return-this-key"

    async def check(name, method, suffix="", status=200, error=None, **options):
        headers = h.headers(**options.pop("header_options", {}))
        answers = await h.same(f"voice {name}", method, base + suffix, headers=headers, **options)
        expected = None if error is None else json.dumps({"error": error}).encode()
        h.result(f"voice {name} outcome", [f"expected HTTP {status} and {error!r}"] if any(
            answer[0] != status or (expected is not None and answer[2] != expected) for answer in answers
        ) else [])
        return answers

    async def post(name, suffix, body, **options):
        return await check(name, "POST", suffix, json=body, **options)

    routes = (("GET", "", None), ("POST", "/providers", provider),
              ("POST", "/providers/example/remove", {}), ("GET", "/providers/example/options", None),
              ("POST", "/active", {"active": "example"}), ("POST", "/speed", {"speed": 1.5}),
              ("POST", "/speak", {"text": "hello"}))
    for method, suffix, body in routes:
        await check(f"{method} {suffix or 'settings'} signed out", method, suffix, status=401,
                    error="sign in", json=body, header_options={"cookie": False})
        if method == "POST":
            await post(f"{suffix} bad origin", suffix, body, status=403, error="bad origin",
                       header_options={"origin": "https://elsewhere.example.test"})
    await check("empty settings", "GET")
    # The generated ID must have the right shape and survive a readback on each side.
    # Compare the remaining response bytes after replacing just that ID with a fixed-width token.
    creates, reads, diffs = [], [], []
    for side in h.sides:
        created = await h.call(side, "POST", base + "/providers", headers=h.headers(), json={"kind": "elevenlabs"})
        read = await h.call(side, "GET", base, headers=h.headers())
        settings = json.loads(created[2]) if created[0] == 200 else {}
        provider_id = settings.get("active")
        if isinstance(provider_id, str) and re.fullmatch(r"[0-9a-f]{12}", provider_id):
            expected = {"id": provider_id, "kind": "elevenlabs", "secret": "ELEVENLABS_API_KEY",
                        "model": "eleven_v3_conversational", "voice": "", "voice_name": "", "has_key": False}
            if settings.get("providers") != [expected] or read[0] != 200 or read[2] != created[2]:
                diffs.append(f"{side.name}: expected the new active provider with its default settings on readback")
            marker_id = b'"' + provider_id.encode() + b'"'
            created = (*created[:2], created[2].replace(marker_id, b'"<provider!_>"'))
            read = (*read[:2], read[2].replace(marker_id, b'"<provider!_>"'))
            await h.call(side, "POST", base + f"/providers/{provider_id}/remove", headers=h.headers())
        else:
            diffs.append(f"{side.name}: expected HTTP 200 and a 12-digit hexadecimal provider ID")
        creates.append(created)
        reads.append(read)
    h.compare_group("voice saves a newly created provider as active", [
        (creates, {"native": h.native("POST", base + "/providers")}),
        (reads, {"native": h.native("GET", base)}),
    ], diffs)
    await post("no active provider", "/speak", {"text": "hello"}, status=400, error="No voice provider is on")

    for side in h.sides:
        store = Store(side.data / "portal.db")
        try:
            store.set_meta("profile", "default")
            store.set_meta("voice:default", {"active": "example", "providers": [provider], "speed": 1.0})
        finally:
            store.db.close()
        side.fake.set_secret("ELEVENLABS_API_KEY", marker)

    shown = await check("settings show key presence without secret value", "GET")
    h.result("voice secret is absent from settings, including headers", [] if all(
        marker.encode() not in body and all(marker.encode() not in value for _, value in headers)
        and json.loads(body)["kinds"][0]["has_key"] is True
        and json.loads(body)["providers"][0]["has_key"] is False for _, headers, body in shown
    ) else ["expected only the key's presence, not its value"])

    await check("unknown options id", "GET", "/providers/missing/options", status=400, error="No such voice provider")
    key_error = "Add ElevenLabs in Settings > Providers"
    await check("options without a key", "GET", "/providers/example/options", status=400, error=key_error)
    await post("cache miss without a key", "/speak", {"text": "uncached"}, status=400, error=key_error)
    for length in (19_999, 20_000, 20_001):
        text = "a" * length
        clip = hashlib.sha256(json.dumps(["elevenlabs", "example-voice", "example-model", text[:20_000]]).encode()).hexdigest()
        for side in h.sides:
            (side.data / "voice" / f"{clip}.mp3").write_bytes(AUDIO)
            (side.data / "voice" / f"{clip}.json").write_text('[ ["word", 0.0, 0.5] ]')
        answers = await post(f"cached speech at {length} characters", "/speak", {"text": text})
        h.result(f"voice cached speech at {length} returns the original clip and timings", [] if all(
            status == 200 and json.loads(body) == {"clip": clip, "words": [["word", 0.0, 0.5]]}
            for status, _, body in answers
        ) else ["wrong clip or timings"])

    for body in ({}, {"text": False}, {"text": "```code```"}):
        await post(f"nothing to speak: {body!r}", "/speak", body, status=400, error="Nothing in that reply to read aloud")
    for body, error in (({}, "Unknown voice provider"), ({"kind": []}, "Unknown voice provider"),
                        ({**provider, "id": "missing"}, "No such voice provider"),
                        ({**provider, "id": 1}, "No such voice provider"),
                        ({**provider, "secret": "1INVALID"}, "The key's secret name can only use letters, digits and _")):
        await post(f"provider refuses {body!r}", "/providers", body, status=400, error=error)
    for length in (63, 64, 65):
        await post(f"provider secret name of {length} characters", "/providers", {**provider, "secret": "K" * length},
                   status=400 if length == 65 else 200,
                   error="The key's secret name can only use letters, digits and _" if length == 65 else None)
    await post("update provider with no selected voice", "/providers", {**provider, "voice": ""})
    await post("no selected voice", "/speak", {"text": "hello"}, status=400, error="Pick a voice in Settings > Model & profile")
    for speed in (1, 1.25, 1.5, 2, 2.5, 3, True, "1.25"):
        await post(f"set speed {speed!r}", "/speed", {"speed": speed})
    for body in ({}, {"speed": 0}, {"speed": 0.99}, {"speed": 3.01}, {"speed": 4}):
        await post(f"unsupported speed {body!r}", "/speed", body, status=400, error="Pick one of the listed speeds")
    await post("invalid float text", "/speed", {"speed": "quick"}, status=400, error="could not convert string to float: 'quick'")
    await post("wrong speed type", "/speed", {"speed": [1]}, status=500)
    for suffix in ("/providers", "/active", "/speed"):
        await post(f"{suffix} wrong body type", suffix, [1], status=500)
    await post("missing active field turns voice off", "/active", {})
    await post("unknown active id", "/active", {"active": "missing"}, status=400, error="No such voice provider")
    await post("wrong active id type", "/active", {"active": True}, status=400, error="No such voice provider")
    await post("set active provider", "/active", {"active": "example"})
    await post("removing an unknown provider is a no-op", "/providers/missing/remove", {})
    await post("remove active provider", "/providers/example/remove", {})
    await post("removed active provider stays off", "/speak", {"text": "hello"}, status=400, error="No voice provider is on")
    for side in h.sides:
        side.fake.vault = None
    answers = await check("settings without a secrets plugin", "GET")
    h.result("voice key presence is unknown without a secrets plugin", [] if all(
        json.loads(body)["kinds"][0]["has_key"] is None for _, _, body in answers
    ) else ["expected null key presence"])
    sides = h.sides
    for side in sides:
        side.fake.vault = {}
        side.task.cancel()
    await asyncio.gather(*(side.task for side in sides), return_exceptions=True)
    try:
        # The first /ws frame reports the hub's current connection state. If the
        # close is still being processed, the hub broadcasts the transition later.
        for side in sides:
            try:
                async with asyncio.timeout(3):
                    async with h.http.ws_connect(side.url + "/ws", headers=h.headers()) as ws:
                        while (await ws.receive_json()).get("kind") != "hub.disconnected":
                            pass
            except TimeoutError:
                h.result("voice agent disconnect", [f"{side.name} did not report hub.disconnected within 3 seconds"])
                return

        answers = await check("settings with agent offline", "GET")
        diffs = []
        for side, (status, _, body) in zip(sides, answers, strict=True):
            try:
                unknown = status == 200 and json.loads(body)["kinds"][0]["has_key"] is None
            except (ValueError, KeyError, IndexError, TypeError):
                unknown = False
            if not unknown:
                diffs.append(f"{side.name}: expected settings with null key presence, got HTTP {status}: {body[:200]!r}")
        h.result("voice key presence is unknown offline", diffs)
        await post("change speed while offline", "/speed", {"speed": 2})
    finally:
        for side in sides:
            await side.dial(h.http)


async def run(h):
    await clips(h)
    await settings_and_cached_speech(h)
