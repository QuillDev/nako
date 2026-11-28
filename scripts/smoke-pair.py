"""Exercise both real services on loopback with disposable homes and no provider accounts."""
import json
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path
from urllib.error import URLError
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
        wait(lambda: request(f'http://127.0.0.1:{api}/api/status', (home / 'agent/api-token').read_text().strip())['transports']['portal'], agent)
        session = request(local + '/sessions', token, {'title': 'sandbox', 'text': '/status'})['session']
        transcript = local + '/sessions/' + session
        wait(lambda: any(m['role'] == 'assistant' and 'profile: default' in m['text'] for m in request(transcript, token)['messages']), agent)
        print('portal created a chat, bun answered /status, and portal read the reply')


if __name__ == '__main__':
    smoke()
