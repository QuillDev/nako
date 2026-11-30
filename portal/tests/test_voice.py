"""Reading a reply aloud with the voice provider set up in Settings > Voice."""

from aiohttp import web
from aiohttp.test_utils import TestServer
from portal import voice


class FakeElevenLabs:
    """ElevenLabs as the portal reaches it: one key, and a clip per text-to-speech call."""

    def __init__(self):
        self.spoken = []

    def app(self):
        app = web.Application()
        app.router.add_post("/v1/text-to-speech/{voice}", self.speak)
        return app

    async def speak(self, request):
        if request.headers.get("xi-api-key") != "sk-good":
            return web.json_response({"detail": {"message": "invalid key"}}, status=401)
        body = await request.json()
        self.spoken.append({"voice": request.match_info["voice"], "model": body["model_id"], "text": body["text"]})
        return web.Response(body=f"mp3:{body['text']}".encode(), content_type="audio/mpeg")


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
        clip = await world.http.get(world.url(f"/api/voice/clips/{first['clip']}"))
        assert clip.status == 200 and await clip.read() == b"mp3:Hey Quill, CI went green."
    finally:
        await server.close()
