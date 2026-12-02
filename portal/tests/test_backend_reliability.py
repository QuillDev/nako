"""Regressions for backend revocation, replay and event-loop responsiveness."""
import asyncio
import base64
import hashlib
import json
import sqlite3
import threading
from pathlib import Path

import aiohttp
import pytest
from conftest import ORIGIN, next_message, until
from portal import hub as hub_module
from portal.hub import Hub
from portal.mesh import MIRROR_STATE, mirror_skills, read_skill_files, skill_manifest
from portal.offline import Offline
from portal.store import LOGIN_RENEW_INTERVAL, LOGIN_TTL, Store


async def socket_ready(http, world, **kwargs):
    ws = await http.ws_connect(world.url('/ws'), headers={'Origin': ORIGIN}, **kwargs)
    await next_message(ws, lambda frame: frame.get('kind') == 'status.synced')
    return ws


async def closed(ws):
    async def receive_close():
        while (await ws.receive()).type == aiohttp.WSMsgType.TEXT:
            pass
        assert ws.closed
    await asyncio.wait_for(receive_close(), 2)


async def test_logout_closes_all_sockets_of_only_that_login(world):
    credential = await world.sign_up()
    sockets = [await socket_ready(world.http, world) for _ in range(2)]
    other_token = world.store.start_login(credential.credential_id)
    async with aiohttp.ClientSession(cookies={'portal': other_token}) as other:
        survivor = await socket_ready(other, world)
        for ws in sockets:
            await ws.send_json({'watch': 'private-chat'})
        response = await world.post('/api/logout')
        assert response.status == 200
        await asyncio.gather(*(closed(ws) for ws in sockets))
        await survivor.send_json({'watch': 'another-chat'})
        await until(lambda: bool(world.hub.subscribers.get('another-chat')))
        await world.hub._publish('another-chat', {'kind': 'event', 'type': 'gateway.message', 'payload': {'text': 'still authorized'}})
        assert (await next_message(survivor, lambda m: m.get('type') == 'gateway.message'))['payload']['text'] == 'still authorized'
        assert 'private-chat' not in world.hub.subscribers
        await survivor.close()


async def test_passkey_removal_closes_every_login_for_the_key(world):
    removed = await world.sign_up()
    sockets = [await socket_ready(world.http, world)]
    token = world.store.start_login(removed.credential_id)
    async with aiohttp.ClientSession(cookies={'portal': token}) as other:
        sockets.append(await socket_ready(other, world))
        await world.sign_up()  # a different passkey authorizes deleting the first one
        survivor = await socket_ready(world.http, world)
        from portal.webauthn import b64url
        response = await world.post('/api/passkeys/' + b64url(removed.credential_id) + '/remove')
        assert response.status == 200
        await asyncio.gather(*(closed(ws) for ws in sockets))
        await world.hub.broadcast({'kind': 'still.connected'})
        await next_message(survivor, lambda m: m.get('kind') == 'still.connected')
        assert world.store.login(token) is None
        await survivor.close()


def test_login_reads_do_not_write_on_every_request_but_renew_and_revoke(tmp_path):
    now = [100.0]
    store = Store(tmp_path / 'portal.db', clock=lambda: now[0])
    store.add_credential(b'one', b'key', 0, 'one')
    token = store.start_login(b'one')
    before = store.db.total_changes
    for tick in range(100):
        now[0] = 100 + tick
        assert store.login(token) == b'one'
    assert store.db.total_changes == before
    now[0] = 100 + LOGIN_RENEW_INTERVAL
    assert store.login(token) == b'one'
    assert store.db.total_changes == before + 1
    now[0] += LOGIN_TTL - 1
    assert store.login(token) == b'one'
    store.remove_credential(b'one')
    assert store.login(token) is None


async def test_slow_subscriber_does_not_delay_fast_one_and_is_removed(monkeypatch):
    monkeypatch.setattr(hub_module, 'SEND_TIMEOUT', 0.1)
    hub = Hub(None)
    delivered = asyncio.Event()

    class Slow:
        async def send(self, frame):
            await asyncio.Event().wait()

    class Fast:
        async def send(self, frame):
            delivered.set()

    slow, fast = Slow(), Fast()
    for client in (slow, fast):
        hub.join(client)
        hub.watch(client, 'chat')
    task = asyncio.create_task(hub._send([slow, fast], {'kind': 'test'}))
    await asyncio.wait_for(delivered.wait(), 0.05)
    await task
    assert slow not in hub.clients
    assert hub.subscribers['chat'] == {fast}
    hub.leave(fast)
    assert hub.subscribers == {}


async def test_broadcast_concurrency_is_bounded():
    hub = Hub(None)
    active = peak = 0
    delivered = []

    class Client:
        async def send(self, frame):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            await asyncio.sleep(0.001)
            delivered.append(frame)
            active -= 1

    for _ in range(hub_module.SEND_CONCURRENCY * 3):
        hub.join(Client())
    await hub.broadcast({'kind': 'test'})
    assert len(delivered) == hub_module.SEND_CONCURRENCY * 3
    assert 1 < peak <= hub_module.SEND_CONCURRENCY


async def test_offline_http_read_reaches_disk_and_clears_live_progress(world, tmp_path):
    home = tmp_path / 'home'
    home.mkdir()
    with sqlite3.connect(home / 'state.db') as db:
        db.executescript("CREATE TABLE sessions (id TEXT, source TEXT, chat_id TEXT, title TEXT, parent_session_id TEXT);"
                         "CREATE TABLE messages (id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT);")
        db.execute("INSERT INTO sessions VALUES ('saved', 'portal', 'chat-saved', 'Saved chat', NULL)")
        db.execute("INSERT INTO messages VALUES (1, 'saved', 'assistant', 'Available offline', 123, NULL, NULL, NULL)")
    world.link.offline = Offline(home, projection=False)
    await world.sign_up()
    world.hub.running.add('saved')
    world.hub.progress['saved'] = {'text': 'stale'}
    await world.gateway.stop(world.hub)
    response = await world.http.get(world.url('/api/sessions/saved'))
    assert response.status == 200, await response.text()
    body = await response.json()
    assert body['gateway'] is False and body['running'] is False
    assert body['messages'][0]['text'] == 'Available offline'
    assert world.hub.progress == {}


async def test_skill_bytes_must_match_manifest_and_retry_next_sync(tmp_path):
    target = tmp_path / 'mirror'
    expected = b'correct skill'
    manifest = {'one/SKILL.md': hashlib.sha256(expected).hexdigest()}

    async def wrong(paths):
        return {paths[0]: base64.b64encode(b'changed in transit').decode()}

    assert await mirror_skills(target, manifest, wrong) == 0
    assert not (target / 'one/SKILL.md').exists()
    assert json.loads((target / MIRROR_STATE).read_text()) == {}

    async def correct(paths):
        return {paths[0]: base64.b64encode(expected).decode()}

    assert await mirror_skills(target, manifest, correct) == 1
    assert (target / 'one/SKILL.md').read_bytes() == expected
    assert json.loads((target / MIRROR_STATE).read_text()) == manifest
    assert await mirror_skills(target, manifest, wrong) == 0


def test_skill_scan_prunes_excluded_and_symlinked_trees_and_fetches_only_wanted(tmp_path, monkeypatch):
    for name in ('skill/SKILL.md', 'skill/data.txt', 'category/DESCRIPTION.md', 'excluded/SKILL.md', '.hidden/SKILL.md', 'node_modules/SKILL.md', 'not-a-skill.txt'):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name)
    (tmp_path / 'link').symlink_to(tmp_path / 'skill', target_is_directory=True)
    manifest = skill_manifest(tmp_path, ['excluded'])
    assert set(manifest) == {'skill/SKILL.md', 'skill/data.txt', 'category/DESCRIPTION.md'}
    # Downloading one file must not open/hash unrelated files, even a huge skill tree.
    original = Path.read_bytes

    def read(path):
        if path.name != 'data.txt':
            raise AssertionError('unrelated file read')
        return original(path)

    monkeypatch.setattr(Path, 'read_bytes', read)
    got = read_skill_files(tmp_path, ['skill/data.txt', '../escape', 'excluded/SKILL.md', 'link/SKILL.md'], ['excluded'])
    assert got == {'skill/data.txt': base64.b64encode(b'skill/data.txt').decode()}


async def test_skill_disk_writes_do_not_block_the_event_loop(tmp_path, monkeypatch):
    writing, release = threading.Event(), threading.Event()
    original = Path.write_bytes

    def slow_write(path, data):
        writing.set()
        assert release.wait(2)
        return original(path, data)

    monkeypatch.setattr(Path, 'write_bytes', slow_write)
    data = b'skill'

    async def fetch(paths):
        return {paths[0]: base64.b64encode(data).decode()}

    task = asyncio.create_task(mirror_skills(tmp_path, {'a/SKILL.md': hashlib.sha256(data).hexdigest()}, fetch))
    try:
        await until(writing.is_set)
        assert not task.done()
    finally:
        release.set()
    assert await task == 1


async def test_logout_also_closes_a_socket_dropped_by_the_hub(world):
    await world.sign_up()
    ws = await socket_ready(world.http, world)
    for client in list(world.hub.clients):
        world.hub.leave(client)
    assert not world.hub.clients
    assert (await world.post('/api/logout')).status == 200
    await closed(ws)


async def test_file_wait_has_a_finite_deadline(tmp_path):
    with pytest.raises(TimeoutError):
        await until((tmp_path / 'never-created').exists, timeout=0.01)


async def test_logout_during_handshake_cannot_register_a_revoked_socket(world, monkeypatch):
    from aiohttp import web

    await world.sign_up()
    prepared, release = asyncio.Event(), asyncio.Event()
    original = web.WebSocketResponse.prepare

    async def prepare(ws, request):
        result = await original(ws, request)
        if request.path == '/ws':
            prepared.set()
            await release.wait()
        return result

    monkeypatch.setattr(web.WebSocketResponse, 'prepare', prepare)
    connecting = asyncio.create_task(world.http.ws_connect(world.url('/ws'), headers={'Origin': ORIGIN}))
    try:
        await asyncio.wait_for(prepared.wait(), 2)
        assert (await world.post('/api/logout')).status == 200
    finally:
        release.set()
    ws = await connecting
    await closed(ws)
    assert not world.hub.clients


async def test_file_allowlist_serves_opened_and_concurrently_delivered_files(world, tmp_path):
    initial = [tmp_path / f'init_{i}.png' for i in range(4)]
    later = [tmp_path / f'later_{i}.png' for i in range(4)]
    secret = tmp_path / 'unlisted.png'
    for i, path in enumerate((*initial, *later, secret)):
        path.write_bytes(f'img-{i}'.encode())

    sid = world.hermes.add_session(
        '20261024_060606_ababab',
        'gallery',
        messages=[('assistant', '\n'.join(f'MEDIA:{p}' for p in initial))],
    )
    await world.sign_up()

    opened = await world.http.get(world.url(f'/api/sessions/{sid}'))
    assert opened.status == 200

    responses = await asyncio.gather(
        *(world.http.get(world.url('/api/file'), params={'session': sid, 'path': str(p)}) for p in initial)
    )
    assert [r.status for r in responses] == [200] * len(initial)
    assert [await r.read() for r in responses] == [p.read_bytes() for p in initial]

    # Newly delivered files requested concurrently all resolve and serve their exact bytes.
    world.hermes._row(sid, 'assistant', '\n'.join(f'MEDIA:{p}' for p in later))
    responses = await asyncio.gather(
        *(world.http.get(world.url('/api/file'), params={'session': sid, 'path': str(p)}) for p in later)
    )
    assert [r.status for r in responses] == [200] * len(later)
    assert [await r.read() for r in responses] == [p.read_bytes() for p in later]

    refused = await world.http.get(world.url('/api/file'), params={'session': sid, 'path': str(secret)})
    assert refused.status == 404


async def test_mid_turn_session_rotation_routes_approval_stream_and_completion_to_new_session(world, monkeypatch):
    monkeypatch.setattr(hub_module, 'TURN_SESSION_TTL', 0.05)
    parent = world.hermes.add_session('20261024_070707_cdcdcd', 'before compaction')
    chat = world.hermes.sessions[parent]['chat']
    await world.sign_up()
    ws = await socket_ready(world.http, world)
    await ws.send_json({'watch': parent})
    await until(lambda: parent in world.hub.subscribers)

    await world.hub.turn_started(chat)
    await world.hub.outgoing(chat, 'm1', 'working before compaction')
    while True:
        frame = await asyncio.wait_for(ws.receive_json(), 2)
        if frame.get('kind') == 'event' and frame.get('type') == 'gateway.message':
            assert frame['session'] == parent
            assert frame['payload']['text'] == 'working before compaction'
            break

    # Simulate context compaction rotating the chat to a child session mid-turn without any /command.
    child = world.hermes.add_session('20261024_070708_efefef', 'after compaction', chat=chat)
    world.hermes.sessions[parent]['chat'] = None
    await ws.send_json({'watch': child})
    await until(lambda: child in world.hub.subscribers)

    # Once the short streaming TTL expires, live outgoing text follows the child session without any /command.
    await asyncio.sleep(0.06)
    await world.hub.outgoing(chat, 'm2', 'continuing in child')
    while True:
        frame = await asyncio.wait_for(ws.receive_json(), 2)
        if frame.get('kind') == 'event' and frame.get('type') == 'gateway.message':
            assert frame['session'] == child
            assert frame['payload']['text'] == 'continuing in child'
            break

    # A second rotation is picked up immediately by ask() and turn_finished() without waiting for the TTL.
    child2 = world.hermes.add_session('20261024_070709_010101', 'after second compaction', chat=chat)
    world.hermes.sessions[child]['chat'] = None
    await ws.send_json({'watch': child2})
    await until(lambda: child2 in world.hub.subscribers)

    await world.hub.ask(chat, {'id': 'req-1', 'method': 'approval', 'params': {'command': 'ls', 'choices': ['once']}})
    while True:
        frame = await asyncio.wait_for(ws.receive_json(), 2)
        if frame.get('kind') == 'request':
            assert frame['session'] == child2
            assert frame['request']['id'] == 'req-1'
            break
    await world.hub.settle('req-1')

    await world.hub.turn_finished(chat, 'success')
    saw_status = saw_complete = False
    while not (saw_status and saw_complete):
        frame = await asyncio.wait_for(ws.receive_json(), 2)
        if frame.get('kind') == 'status' and frame.get('session') == child2 and frame.get('status') == 'done':
            saw_status = True
        if frame.get('kind') == 'event' and frame.get('type') == 'message.complete' and frame.get('session') == child2:
            saw_complete = True
    assert parent not in world.hub.running
    assert child not in world.hub.running
    assert child2 not in world.hub.running
    await ws.close()


def test_store_prunes_expired_auth_rows_and_keeps_group_updates_atomic(tmp_path):
    from portal.store import LOGIN_TTL, SETUP_TTL, Store

    now = [1000.0]
    store = Store(tmp_path / 'portal.db', clock=lambda: now[0])
    store.add_credential(b'cred-1', b'key-1', 0, 'laptop')

    old_login = store.start_login(b'cred-1')
    old_setup = store.new_setup_link()
    assert store.login(old_login) == b'cred-1'
    assert store.setup_link_valid(old_setup) is True

    # After expiry, issuing a new login or setup link prunes expired rows automatically.
    now[0] += max(LOGIN_TTL, SETUP_TTL) + 10
    fresh_login = store.start_login(b'cred-1')
    fresh_setup = store.new_setup_link()
    assert store.login(old_login) is None
    assert store.login(fresh_login) == b'cred-1'
    assert store.setup_link_valid(old_setup) is False
    assert store.setup_link_valid(fresh_setup) is True
    assert store._run('SELECT COUNT(*) FROM logins')[0][0] == 1
    assert store._run('SELECT COUNT(*) FROM setup_links')[0][0] == 1

    # Group membership join, rename clash guard, and atomic deletion stay consistent.
    g1 = store.create_group('Alpha', 'blue')
    g2 = store.create_group('Beta', 'green')
    store.set_chat_group('chat-a', g1['id'])
    store.set_chat_group('chat-b', g2['id'])
    assert store.chat_groups() == {'chat-a': g1, 'chat-b': g2}

    with pytest.raises(ValueError, match="already a group"):
        store.update_group(g1['id'], name='beta')
    renamed = store.update_group(g1['id'], name='Gamma', color='purple')
    assert store.chat_groups()['chat-a'] == renamed

    store.delete_group(g1['id'])
    assert store.chat_groups() == {'chat-b': g2}
    assert store._run('SELECT COUNT(*) FROM chat_group_members WHERE group_id=?', (g1['id'],))[0][0] == 0
