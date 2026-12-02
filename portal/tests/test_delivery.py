import asyncio
import base64
import struct
from pathlib import Path

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from portal import push
from portal.store import Store

pytestmark = pytest.mark.asyncio
ROOT = Path(__file__).resolve().parents[1]


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def decrypt_like_a_browser(body, receiver, auth):
    """RFC 8291 from the receiving side, written from the spec rather than the sender."""
    salt, record_size, key_len = body[:16], struct.unpack(">I", body[16:20])[0], body[20]
    sender_public = body[21 : 21 + key_len]
    ciphertext = body[21 + key_len :]
    assert record_size == 4096
    shared = receiver.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), sender_public))
    receiver_public = receiver.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)

    def hkdf(s, ikm, info, n):
        return HKDF(algorithm=hashes.SHA256(), length=n, salt=s, info=info).derive(ikm)

    ikm = hkdf(auth, shared, b"WebPush: info\x00" + receiver_public + sender_public, 32)
    plain = AESGCM(hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)).decrypt(hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12), ciphertext, None)
    assert plain.endswith(b"\x02")
    return plain[:-1]


async def test_a_push_reaches_the_browser_encrypted_and_dead_subscriptions_are_dropped(tmp_path):
    receiver = ec.generate_private_key(ec.SECP256R1())
    auth = b"0123456789abcdef"
    received = []

    async def service(request):
        received.append((request.match_info["id"], dict(request.headers), await request.read()))
        return web.Response(status=201 if request.match_info["id"] == "live" else 410)

    app = web.Application()
    app.router.add_post("/push/{id}", service)
    server = TestServer(app)
    await server.start_server()
    store = Store(tmp_path / "portal.db")
    keys = {"p256dh": b64(receiver.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)), "auth": b64(auth)}
    live_url = str(server.make_url("/push/live"))
    store.add_push(live_url, keys)
    store.add_push(str(server.make_url("/push/gone")), keys)
    vapid = push.Vapid(tmp_path / "vapid.pem", "mailto:owner@example.test")

    import aiohttp

    async with aiohttp.ClientSession() as http:
        delivered = await push.Pusher(http, store, vapid).notify("fix the build", "done", "20261024_020202_bbbbbb")
    await server.close()

    assert delivered == 1
    live = next(r for r in received if r[0] == "live")
    assert live[1]["Content-Encoding"] == "aes128gcm"
    assert live[1]["Authorization"].startswith("vapid t=") and f"k={vapid.public_key}" in live[1]["Authorization"]
    assert b"fix the build" not in live[2]
    assert decrypt_like_a_browser(live[2], receiver, auth) == b'{"title": "fix the build", "body": "done", "session": "20261024_020202_bbbbbb"}'
    assert [s["endpoint"] for s in store.pushes()] == [live_url]
    # The same identity survives a restart, or every existing subscription would break.
    assert push.Vapid(tmp_path / "vapid.pem", "mailto:x").public_key == vapid.public_key


async def test_push_delivers_to_all_devices_concurrently_without_waiting_on_slow_endpoints(tmp_path, monkeypatch):
    import aiohttp

    receiver = ec.generate_private_key(ec.SECP256R1())
    auth = b"0123456789abcdef"
    fast_arrived = asyncio.Event()
    slow_started = asyncio.Event()
    release_slow = asyncio.Event()

    async def service(request):
        if request.match_info["id"] == "slow":
            slow_started.set()
            await release_slow.wait()
            return web.Response(status=201)
        fast_arrived.set()
        return web.Response(status=201)

    app = web.Application()
    app.router.add_post("/push/{id}", service)
    server = TestServer(app)
    await server.start_server()
    store = Store(tmp_path / "portal.db")
    keys = {"p256dh": b64(receiver.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)), "auth": b64(auth)}
    # Register the slow device FIRST so serial delivery would block the fast device behind it.
    store.add_push(str(server.make_url("/push/slow")), keys)
    store.add_push(str(server.make_url("/push/fast")), keys)
    vapid = push.Vapid(tmp_path / "vapid.pem", "mailto:owner@example.test")

    async with aiohttp.ClientSession() as http:
        task = asyncio.create_task(push.Pusher(http, store, vapid).notify("build", "green", "s1"))
        try:
            await asyncio.wait_for(asyncio.gather(slow_started.wait(), fast_arrived.wait()), 2)
        finally:
            release_slow.set()
        delivered = await asyncio.wait_for(task, 2)
    await server.close()
    assert delivered == 2
