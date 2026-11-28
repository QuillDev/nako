"""A Python-enrolled credential signs in with Bun, then opens the existing portal."""
import asyncio
import json
import os

import aiohttp
import pytest
from conftest import ORIGIN, ROOT, next_message


@pytest.mark.asyncio
async def test_existing_passkey_and_portal_cookie(world, tmp_path):
    sid = world.hermes.add_session('20261024_020202_bbbbbb', 'existing chat', messages=[('user', 'before migration')])
    key = await world.sign_up()
    site = 'https://portal.test'
    key.origin = site
    config = tmp_path / 'config.json'
    config.write_text(json.dumps({'data': str(world.store.path.parent), 'origin': site}))
    proc = await asyncio.create_subprocess_exec(
        'bun', str(ROOT / 'server/main.ts'), str(config), '0',
        stdout=asyncio.subprocess.PIPE, env={'HOME': str(tmp_path), 'PATH': os.environ['PATH']},
    )
    try:
        url = (await asyncio.wait_for(proc.stdout.readline(), 8)).decode().strip()
        async with aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar()) as http:
            headers = {'Origin': site}
            options = await http.post(f'{url}/api/login/options', headers=headers)
            assert options.status == 200, await options.text()
            ceremony = await options.json()
            body = {'challenge_id': ceremony['challenge_id'], 'credential': key.get(ceremony)}
            login = await http.post(f'{url}/api/login/finish', headers=headers, json=body)
            assert login.status == 200, await login.text()
            cookie = login.cookies['__Host-portal']
            assert cookie['secure'] and cookie['httponly'] and cookie['samesite'] == 'Strict'
            assert world.store.login(cookie.value) == key.credential_id
            # Python's test server is plain HTTP, so it uses the HTTP cookie name.
            signed = {'Cookie': f'portal={cookie.value}'}
            me = await http.get(world.url('/api/me'), headers=signed)
            assert (await me.json())['signed_in']
            async with http.ws_connect(world.url('/ws'), headers=signed, origin=ORIGIN) as ws:
                await ws.send_json({'watch': sid})
                path = world.url(f'/api/sessions/{sid}')
                opened = await (await http.get(path, headers=signed)).json()
                assert opened['messages'][0]['text'] == 'before migration'
                sent = await http.post(path + '/messages', data={'text': 'after migration'}, headers={**signed, 'Origin': ORIGIN})
                assert sent.status == 200
                reply = await next_message(ws, lambda m: m.get('type') == 'gateway.message')
                assert reply['payload']['text'] == world.hermes.reply
                await next_message(ws, lambda m: m.get('type') == 'message.complete')
            async with http.ws_connect(world.url('/ws'), headers=signed, origin=ORIGIN) as ws:
                await ws.send_json({'watch': sid})
                resumed = await (await http.get(path, headers=signed)).json()
                assert [m['text'] for m in resumed['messages']] == ['before migration', 'after migration', world.hermes.reply]
            logout = await http.post(world.url('/api/logout'), headers={**signed, 'Origin': ORIGIN})
            assert logout.status == 200
            assert not (await (await http.get(world.url('/api/me'), headers=signed)).json())['signed_in']
            replay = await http.post(f'{url}/api/login/finish', headers=headers, json=body)
            assert replay.status == 400 and not replay.cookies
    finally:
        if proc.returncode is None:
            proc.terminate()
        await asyncio.wait_for(proc.wait(), 5)
