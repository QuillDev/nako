"""Reading a reply aloud with the voice provider set up in Settings > Voice."""

import base64

from aiohttp import web
from aiohttp.test_utils import TestServer
from portal import voice


class FakeElevenLabs:
    """ElevenLabs as the portal reaches it: one key, and a clip per text-to-speech call."""

    def __init__(self):
        self.spoken = []

    def app(self):
        app = web.Application()
        app.router.add_post("/v1/text-to-speech/{voice}/with-timestamps", self.speak)
        return app

    async def speak(self, request):
        if request.headers.get("xi-api-key") != "sk-good":
            return web.json_response({"detail": {"message": "invalid key"}}, status=401)
        body = await request.json()
        self.spoken.append({"voice": request.match_info["voice"], "model": body["model_id"], "text": body["text"]})
        # Each character takes a tenth of a second.
        text = body["text"]
        return web.json_response({
            "audio_base64": base64.b64encode(f"mp3:{text}".encode()).decode(),
            "alignment": {
                "characters": list(text),
                "character_start_times_seconds": [i / 10 for i in range(len(text))],
                "character_end_times_seconds": [(i + 1) / 10 for i in range(len(text))],
            },
        })


async def test_a_reply_is_read_in_the_saved_voice_once_and_replayed_from_the_clip(world, monkeypatch):
    await world.sign_up()
    fake = FakeElevenLabs()
    server = TestServer(fake.app())
    await server.start_server()
    monkeypatch.setattr(voice.ElevenLabs, "base", str(server.make_url("")).rstrip("/"))
    reply = "Hey **Quill**, CI went green.\n\n```sh\ngh pr merge\n```\n\nMEDIA:/tmp/shot.png\n<signoff>done</signoff>"
    try:
        off = await world.post("/api/voice/speak", {"text": reply})
        assert off.status == 400 and fake.spoken == []

        saved = await (await world.post("/api/voice/providers", {"kind": "elevenlabs", "voice": "fiona-id", "voice_name": "Fiona"})).json()
        assert saved["active"] == saved["providers"][0]["id"]
        assert saved["providers"][0]["has_key"] is False

        await world.post("/api/secrets/ELEVENLABS_API_KEY", {"value": "sk-good"})
        first = await (await world.post("/api/voice/speak", {"text": reply})).json()
        again = await (await world.post("/api/voice/speak", {"text": reply})).json()

        assert fake.spoken == [{"voice": "fiona-id", "model": "eleven_v3_conversational", "text": "Hey Quill, CI went green."}]
        assert again["clip"] == first["clip"]
        assert first["words"] == again["words"] == [
            ["Hey", 0.0, 0.3], ["Quill,", 0.4, 1.0], ["CI", 1.1, 1.3], ["went", 1.4, 1.8], ["green.", 1.9, 2.5],
        ]
        faster = await (await world.post("/api/voice/speed", {"speed": 2.5})).json()
        assert faster["speed"] == 2.5
        assert (await (await world.http.get(world.url("/api/voice"))).json())["speed"] == 2.5
        assert (await world.post("/api/voice/speed", {"speed": 9})).status == 400
        clip = await world.http.get(world.url(f"/api/voice/clips/{first['clip']}"))

        assert clip.status == 200 and await clip.read() == b"mp3:Hey Quill, CI went green."
    finally:
        await server.close()


async def test_each_profile_keeps_its_own_voice(world):
    await world.sign_up()
    await world.post("/api/voice/providers", {"kind": "elevenlabs", "voice": "fiona-id", "voice_name": "Fiona"})
    await world.post("/api/voice/speed", {"speed": 2})

    await world.post("/api/profile", {"profile": "work"})
    work = await (await world.http.get(world.url("/api/voice"))).json()
    assert (work["active"], work["providers"], work["speed"]) == (None, [], 1)
    await world.post("/api/voice/providers", {"kind": "elevenlabs", "voice": "kai-id", "voice_name": "Kai"})

    await world.post("/api/profile", {"profile": "default"})
    home = await (await world.http.get(world.url("/api/voice"))).json()
    assert [p["voice"] for p in home["providers"]] == ["fiona-id"] and home["speed"] == 2
