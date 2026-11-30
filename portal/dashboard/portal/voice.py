"""Reading replies aloud: each profile's voice providers, which one is on, and the clips they made.

Settings live in the store's meta (`voice:<profile>`), the API keys in the agent's secrets, and each clip
under `<data>/voice/<hash>.mp3`, so reading the same reply again costs nothing. A provider kind
is an entry in KINDS: its label, its default secret name, and how it lists models and voices and
turns text into MP3 bytes. Adding a provider later is one more entry there.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import uuid
from pathlib import Path

import aiohttp

# What a provider may be asked for in one request; longer replies go in pieces and are joined.
PIECE_CHARS = 4500
# Longest reply read aloud, so one click can't spend a month of credits.
MAX_CHARS = 20000
# Playback speeds on offer. The player speeds the clip up, so it costs nothing and keeps the pitch.
SPEEDS = (1.0, 1.25, 1.5, 2.0, 2.5, 3.0)
CLIP = re.compile(r"^[0-9a-f]{64}$")
SECRET_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
TIMEOUT = aiohttp.ClientTimeout(total=120)


class ElevenLabs:
    label = "ElevenLabs"
    secret = "ELEVENLABS_API_KEY"
    model = "eleven_v3_conversational"
    base = "https://api.elevenlabs.io"

    async def _get(self, http, key, path):
        async with http.get(self.base + path, headers={"xi-api-key": key}, timeout=TIMEOUT) as response:
            if response.status != 200:
                raise ValueError(await _provider_error(self.label, response))
            return await response.json()

    async def models(self, http, key):
        rows = await self._get(http, key, "/v1/models")
        return [{"value": m["model_id"], "label": m.get("name") or m["model_id"]} for m in rows if m.get("can_do_text_to_speech")]

    async def voices(self, http, key):
        rows = (await self._get(http, key, "/v2/voices?page_size=100"))["voices"]
        return [{"value": v["voice_id"], "label": v.get("name") or v["voice_id"]} for v in rows]

    async def speak(self, http, key, voice, model, text):
        """The MP3 bytes, and when each character of the text is said (start, end seconds)."""
        url = f"{self.base}/v1/text-to-speech/{voice}/with-timestamps?output_format=mp3_44100_128"
        body = {"text": text, "model_id": model}
        async with http.post(url, json=body, headers={"xi-api-key": key}, timeout=TIMEOUT) as response:
            if response.status != 200:
                raise ValueError(await _provider_error(self.label, response))
            data = await response.json()
        timing = data.get("alignment") or {}
        chars = list(zip(timing.get("characters") or [], timing.get("character_start_times_seconds") or [], timing.get("character_end_times_seconds") or [], strict=False))
        return base64.b64decode(data["audio_base64"]), chars


KINDS = {"elevenlabs": ElevenLabs()}


async def _provider_error(label, response):
    try:
        detail = (await response.json()).get("detail")
        message = detail.get("message") if isinstance(detail, dict) else detail
    except (aiohttp.ContentTypeError, json.JSONDecodeError, AttributeError):
        message = None
    if response.status == 401:
        return f"{label} didn't accept the API key"
    return f"{label} said: {message}" if message else f"{label} answered {response.status}"


_FENCE = re.compile(r"```.*?(?:```|$)", re.DOTALL)
_SIGN_OFF = re.compile(r"<signoff>.*?</signoff>", re.DOTALL | re.IGNORECASE)
_TAG_LINE = re.compile(r"^[^\S\n]*(?:MEDIA|SECRET):.*$", re.MULTILINE | re.IGNORECASE)
_TABLE_LINE = re.compile(r"^[^\S\n]*\|.*$", re.MULTILINE)
_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_URL = re.compile(r"<?https?://\S+?>?(?=[\s)]|[.,;:!?](?:\s|$)|$)")
_HEADING = re.compile(r"^[^\S\n]*#{1,6}[^\S\n]+", re.MULTILINE)
_BULLET = re.compile(r"^[^\S\n]*(?:[-*+]|\d+[.)])[^\S\n]+", re.MULTILINE)
_MARKS = re.compile(r"[*_~`>]+")


def speakable(text: str) -> str:
    """A reply as it should sound: no code, tables, links, file tags or markdown marks."""
    text = _SIGN_OFF.sub(" ", text)
    text = _FENCE.sub(" ", text)
    text = _TAG_LINE.sub("", text)
    text = _TABLE_LINE.sub("", text)
    text = _LINK.sub(r"\1", text)
    text = _URL.sub("", text)
    text = _HEADING.sub("", text)
    text = _BULLET.sub("", text)
    text = _MARKS.sub("", text)
    paragraphs = [" ".join(p.split()) for p in re.split(r"\n\s*\n", text)]
    return "\n\n".join(p for p in paragraphs if p)


def words(chars, offset=0.0):
    """Characters with times grouped into words: [word, start, end], shifted by offset seconds."""
    out, current = [], None
    for char, start, end in chars:
        if char.isspace():
            current = None
            continue
        if current is None:
            current = [char, start + offset, end + offset]
            out.append(current)
        else:
            current[0] += char
            current[2] = end + offset
    return [[w, round(a, 3), round(b, 3)] for w, a, b in out]


def pieces(text: str, size: int = PIECE_CHARS) -> list[str]:
    """Text cut at paragraph, then sentence, then word breaks into pieces no longer than size."""
    out, current = [], ""
    for unit in re.split(r"(?<=\n\n)|(?<=[.!?]) ", text):
        while len(unit) > size:
            cut = unit.rfind(" ", 0, size) if " " in unit[:size] else size
            out.append(unit[:cut].strip())
            unit = unit[cut:]
        if current and len(current) + len(unit) > size:
            out.append(current.strip())
            current = ""
        current += unit if not current or current.endswith("\n") else " " + unit
    if current.strip():
        out.append(current.strip())
    return [p for p in out if p]


class Voice:
    def __init__(self, store, clips_dir: Path):
        self.store = store
        self.clips = Path(clips_dir)
        self.http = None

    async def lifecycle(self, _app):
        self.http = aiohttp.ClientSession()
        yield
        await self.http.close()

    def _profile(self):
        """The profile on screen: voice settings are its own."""
        return self.store.meta("profile", None) or "default"

    def settings(self):
        profile = self._profile()
        saved = self.store.meta(f"voice:{profile}", None)
        # Settings saved before voice was per profile belong to the default profile.
        if saved is None and profile == "default":
            saved = self.store.meta("voice", None)
        saved = saved or {}
        return {"active": saved.get("active"), "providers": list(saved.get("providers") or []), "speed": float(saved.get("speed") or 1)}

    def _save(self, settings):
        self.store.set_meta(f"voice:{self._profile()}", settings)
        return settings

    def _provider(self, provider_id):
        for row in self.settings()["providers"]:
            if row["id"] == provider_id:
                return row
        raise ValueError("No such voice provider")

    def put_provider(self, body):
        kind = str(body.get("kind") or "")
        if kind not in KINDS:
            raise ValueError("Unknown voice provider")
        secret = str(body.get("secret") or KINDS[kind].secret)
        if not SECRET_NAME.match(secret):
            raise ValueError("The key's secret name can only use letters, digits and _")
        settings = self.settings()
        provider_id = str(body.get("id") or "") or uuid.uuid4().hex[:12]
        old = next((p for p in settings["providers"] if p["id"] == provider_id), None)
        if body.get("id") and old is None:
            raise ValueError("No such voice provider")
        row = {
            "id": provider_id,
            "kind": kind,
            "secret": secret,
            "model": str(body.get("model") or (old or {}).get("model") or KINDS[kind].model),
            "voice": str(body.get("voice") if "voice" in body else (old or {}).get("voice") or ""),
            "voice_name": str(body.get("voice_name") if "voice_name" in body else (old or {}).get("voice_name") or ""),
        }
        settings["providers"] = [row if p["id"] == provider_id else p for p in settings["providers"]]
        if old is None:
            settings["providers"].append(row)
        if settings["active"] is None:
            settings["active"] = provider_id
        return self._save(settings)

    def remove_provider(self, provider_id):
        settings = self.settings()
        settings["providers"] = [p for p in settings["providers"] if p["id"] != provider_id]
        if settings["active"] == provider_id:
            settings["active"] = None
        return self._save(settings)

    def set_active(self, provider_id):
        settings = self.settings()
        if provider_id is not None:
            self._provider(provider_id)
        settings["active"] = provider_id
        return self._save(settings)

    def set_speed(self, speed):
        """How fast clips play, as a multiple of the voice's own pace."""
        speed = float(speed)
        if speed not in SPEEDS:
            raise ValueError("Pick one of the listed speeds")
        settings = self.settings()
        settings["speed"] = speed
        return self._save(settings)

    async def _key(self, provider, secret_of):
        key = await secret_of(provider["secret"])
        if not key:
            raise ValueError(f"Add {KINDS[provider['kind']].label} in Settings > Providers")
        return key

    async def options(self, provider_id, secret_of):
        """The models and voices a provider offers this key."""
        provider = self._provider(provider_id)
        kind = KINDS[provider["kind"]]
        key = await self._key(provider, secret_of)
        return {"models": await kind.models(self.http, key), "voices": await kind.voices(self.http, key)}

    async def speak(self, text, secret_of):
        """A clip of the reply in the active voice, made once and kept: its id and its word timings."""
        settings = self.settings()
        if settings["active"] is None:
            raise ValueError("No voice provider is on")
        provider = self._provider(settings["active"])
        if not provider["voice"]:
            raise ValueError("Pick a voice in Settings > Model & profile")
        spoken = speakable(text)[:MAX_CHARS]
        if not spoken:
            raise ValueError("Nothing in that reply to read aloud")
        clip = hashlib.sha256(json.dumps([provider["kind"], provider["voice"], provider["model"], spoken]).encode()).hexdigest()
        path = self.clips / f"{clip}.mp3"
        timing = self.clips / f"{clip}.json"
        if path.exists() and timing.exists():
            return clip, json.loads(timing.read_text())
        kind = KINDS[provider["kind"]]
        key = await self._key(provider, secret_of)
        audio, said, offset = [], [], 0.0
        for piece in pieces(spoken):
            data, chars = await kind.speak(self.http, key, provider["voice"], provider["model"], piece)
            audio.append(data)
            said += words(chars, offset)
            offset += max((end for _, _, end in chars), default=0.0)
        self.clips.mkdir(parents=True, exist_ok=True)
        timing.write_text(json.dumps(said))
        partial = path.with_suffix(".part")
        partial.write_bytes(b"".join(audio))
        partial.replace(path)
        return clip, said

    def clip_path(self, clip):
        path = self.clips / f"{clip}.mp3"
        if not CLIP.match(clip) or not path.exists():
            raise LookupError(clip)
        return path


def kinds():
    return [{"kind": name, "label": kind.label, "secret": kind.secret, "model": kind.model} for name, kind in KINDS.items()]
