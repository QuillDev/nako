"""Exercise both real services on loopback with disposable homes and no provider accounts."""
import json
import os
import secrets
import shutil
import socket
import sqlite3
import sys
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]


def ports():
    for _ in range(100):
        with socket.socket() as a, socket.socket() as b:
            a.bind(('127.0.0.1', 0))
            port = a.getsockname()[1]
            try:
                b.bind(('127.0.0.1', port + 1))
                return port
            except OSError:
                continue
    raise RuntimeError('no free loopback port pair')


def request(url, token, body=None):
    req = Request(url, headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
                  data=json.dumps(body).encode() if body is not None else None)
    with urlopen(req, timeout=3) as res:
        return json.load(res)


def wait(check, child):
    for _ in range(120):
        if child.poll() is not None:
            raise RuntimeError(f'service exited: {child.returncode}')
        try:
            if check():
                return
        except (FileNotFoundError, URLError):
            pass
        time.sleep(0.1)
    raise TimeoutError('service did not respond in time')


def stop(child):
    child.terminate()
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def smoke():
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
        home = Path(tmp)
        data = home / 'portal'
        data.mkdir(mode=0o700)
        port = ports()
        api = ports()
        while api in (port, port + 1):
            api = ports()
        local = f'http://127.0.0.1:{port + 1}'
        origin = f'http://localhost:{port}'
        token = secrets.token_urlsafe()
        (data / 'local-token').write_text(token)
        config = data / 'server.json'
        config.write_text(json.dumps(dict(data=str(data), home=str(home / 'agent'), origin=origin,
                                          port=port, contact='mailto:test@example.test', code='sandbox')))
        env = dict(HOME=tmp, PATH=os.environ['PATH'], NAKO_BUN_HOME=str(home / 'agent'))
        portal = subprocess.Popen([ROOT / 'portal/.venv/bin/python', ROOT / 'portal/dashboard/serve.py', config], env=env)
        cleanup.callback(stop, portal)
        wait(lambda: (data / 'local-url').is_file(), portal)
        agent = subprocess.Popen([shutil.which('bun'), ROOT / 'agent/bin/nako-bun.ts', 'serve', '--port', str(api),
                                  '--portal-dir', data, '--no-cron', '--no-mcp', '--no-discord', '--no-slack'], env=env)
        cleanup.callback(stop, agent)
        # Handovers detach the successor. Stop whichever gateway now owns this disposable home.
        control = ROOT / 'agent/src/gateway/control.ts'
        cleanup.callback(subprocess.run, [shutil.which('bun'), '-e',
            f'import {{ readEndpoint, callEndpoint }} from {json.dumps(str(control))}; '
            'await callEndpoint(readEndpoint(process.env.NAKO_BUN_HOME), "stop")'], env=env, timeout=5)
        wait(lambda: request(f'http://127.0.0.1:{api}/api/status', (home / 'agent/api-token').read_text().strip())['transports']['portal'], agent)
        session = request(local + '/sessions', token, {'title': 'sandbox', 'text': '/status'})['session']
        transcript = local + '/sessions/' + session
        wait(lambda: any(m['role'] == 'assistant' and 'profile: default' in m['text'] for m in request(transcript, token)['messages']), agent)
        # Seed a historic failure in the disposable transcript and exercise the signed-in gateway route.
        with sqlite3.connect(home / 'agent/state.db') as state:
            state.execute("INSERT INTO messages(session_id, role, tool_name, content, timestamp) VALUES (?, 'tool', 'terminal', ?, ?)",
                          (session, '{"exit_code":7,"output":"test"}', time.time()))
        sys.path.insert(0, str(ROOT / 'portal/dashboard'))
        from portal.store import Store
        store = Store(data / 'portal.db')
        store.add_credential(b'smoke', b'fixture', 0, 'fixture')
        login = store.start_login(b'smoke')
        url = f'http://127.0.0.1:{port}/api/errors'
        try:
            urlopen(url, timeout=3)
        except HTTPError as exc:
            assert exc.code == 401
        else:
            raise AssertionError('errors accessible without sign-in')
        with urlopen(Request(url, headers={'Cookie': 'portal=' + login}), timeout=3) as res:
            row = json.load(res)['errors'][0]
            assert row['session'] == session and row['detail'] == 'Process exited with code 7\ntest'
        def signed(path, body=None):
            req = Request(origin + path, data=json.dumps(body).encode() if body else None,
                          headers={'Cookie': 'portal=' + login, 'Origin': origin, 'Content-Type': 'application/json'})
            with urlopen(req, timeout=10) as res:
                return json.load(res)
        before = signed('/api/backend')
        assert before['active'] == 'bun'
        restarted = signed('/api/gateway/restart', {'action': 'start'})
        assert restarted['phase'] == 'done' and restarted['online']
        promoted = subprocess.run([shutil.which('bun'), ROOT / 'agent/bin/nako-bun.ts', 'handoff'],
                                  env=env, capture_output=True, check=True, timeout=10)
        assert promoted.stdout
        assert signed('/api/backend')['active'] == 'bun'
        request(transcript + '/messages', token, {'text': '/status'})
        wait(lambda: len([m for m in request(transcript + '?last=10', token)['messages']
                          if m['role'] == 'assistant' and 'profile: default' in m['text']]) == 2, portal)
        print('Portal and release CLI each promoted a new gateway; the original chat answered again')
        print('signed-in Portal found the historical tool failure through the agent gateway')
        print('portal created a chat, bun answered /status, and portal read the reply')


if __name__ == '__main__':
    smoke()
