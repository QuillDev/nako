"""Exercise both real services on loopback with disposable homes and no provider accounts.

    portal/.venv/bin/python scripts/smoke-pair.py [--front | --alone] [--release <dir>] [--portal-db <portal.db>]

`--front` runs the portal as a service would with `"front": true` in server.json (scripts/portal.sh:
the Bun front before Python) and adds what only that mode has: a chat streamed over /ws, the 409
stale-code handover and a restart of the pair. `--alone` runs it with `"front": "alone"` (Bun with
no Python process) through the same set, plus a first start on an empty data dir whose setup link
must register a passkey, and a crash that must exit non-zero. `--release` runs an installed release
instead of this checkout. `--portal-db` copies that portal.db (never opening it) and checks the
front (or, with `--alone`, Bun alone) reads the copy as Python alone does.
"""
import argparse
import asyncio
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


def ports(count=2):
    """`count` free loopback ports in a row; the first is returned."""
    for _ in range(200):
        with ExitStack() as held:
            first = held.enter_context(socket.socket())
            first.bind(('127.0.0.1', 0))
            port = first.getsockname()[1]
            try:
                for n in range(1, count):
                    held.enter_context(socket.socket()).bind(('127.0.0.1', port + n))
                return port
            except OSError:
                continue
    raise RuntimeError('no free loopback ports')


def request(url, token, body=None):
    req = Request(url, headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
                  data=json.dumps(body).encode() if body is not None else None)
    with urlopen(req, timeout=10) as res:
        return json.load(res)


def wait(check, child, seconds=12):
    """`check()` true within `seconds`; `child` (None: no process to watch) must not exit meanwhile."""
    for _ in range(int(seconds * 10)):
        if child is not None and child.poll() is not None:
            raise RuntimeError(f'service exited: {child.returncode}')
        try:
            if check():
                return
        except (FileNotFoundError, URLError, ConnectionError, HTTPError):
            pass
        time.sleep(0.1)
    raise TimeoutError('service did not respond in time')


def stop(child):
    if child.poll() is not None:
        return
    child.terminate()
    try:
        child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


class Pair:
    """One portal server (Python alone, the front before it, or Bun alone) on a data dir of its own.
    `front` is server.json's setting: False, True or "alone"."""

    def __init__(self, root, data, front, cleanup, env, port=None):
        self.root, self.data, self.front, self.env = root, data, front, env
        # The front takes port and port+1; Python behind it takes port+2 and port+3.
        self.port = port or ports(4)
        self.local = f'http://127.0.0.1:{self.port + 1}'
        self.origin = f'http://localhost:{self.port}'
        self.config = data / 'server.json'
        # Both servers' output, kept to check what each one started.
        self.log = data.parent / 'portal.log'
        cleanup.callback(lambda: self.child and stop(self.child))
        self.child = None

    def write_config(self, **extra):
        self.config.write_text(json.dumps(dict(data=str(self.data), origin=self.origin, port=self.port,
                                               contact='mailto:test@example.test', code='sandbox',
                                               front=self.front, **extra)))

    def start(self):
        (self.data / 'local-url').unlink(missing_ok=True)
        argv = ['bash', self.root / 'scripts/portal.sh', self.config] if self.front else \
            [self.root / 'portal/.venv/bin/python', self.root / 'portal/dashboard/serve.py', self.config]
        with self.log.open('ab') as log:
            self.child = subprocess.Popen(argv, env=self.env, stdout=log, stderr=subprocess.STDOUT)
        wait(lambda: (self.data / 'local-url').is_file() and listening(self.port) and listening(self.port + 1), self.child, 60)
        # Behind the front, Python's local-url names the front's loopback port, not its own; Bun alone writes its own.
        assert (self.data / 'local-url').read_text().strip() == self.local, (self.data / 'local-url').read_text()


def pollers(pair):
    """Which servers polled GitHub for PRs and which skipped the background work: Python logs with a
    level (`WARNING prs: ...`), Bun's PR service writes the bare line (`prs: ...`)."""
    lines = pair.log.read_text(errors='replace').splitlines()
    python = [line for line in lines if ' WARNING prs: ' in line or ' INFO prs: ' in line]
    bun = [line for line in lines if line.startswith('prs: ')]
    skipped = [line for line in lines if 'portal: behind the Bun front' in line]
    return python, bun, skipped


def listening(port):
    with socket.socket() as probe:
        probe.settimeout(0.5)
        return probe.connect_ex(('127.0.0.1', port)) == 0


def signed_in(data, root):
    """A login on this portal.db, made the way the app's sign-in makes one."""
    sys.path.insert(0, str(root / 'portal/dashboard'))
    from portal.store import Store
    store = Store(data / 'portal.db')
    store.add_credential(b'smoke', b'fixture', 0, 'fixture')
    login = store.start_login(b'smoke')
    store.db.close()
    return login


def answers(pair, token, transcript):
    return [m for m in request(transcript + '?last=20', token)['messages'] if m['role'] == 'assistant' and 'profile: default' in m['text']]


async def streamed(pair, login, session):
    """Watch the chat over /ws, send /status through the app's message route, and collect what streams."""
    import aiohttp
    headers = {'Cookie': 'portal=' + login, 'Origin': pair.origin}
    async with aiohttp.ClientSession() as http, http.ws_connect(pair.origin + '/ws', headers=headers) as ws:
        await ws.send_json({'watch': session})
        form = aiohttp.FormData()
        form.add_field('text', '/status')
        async with http.post(f'{pair.origin}/api/sessions/{session}/messages', data=form, headers=headers) as sent:
            assert sent.status == 200, (sent.status, await sent.text())
        frames = []
        async with asyncio.timeout(30):
            async for message in ws:
                frame = json.loads(message.data)
                if frame.get('session') == session:
                    frames.append(frame)
                if frame.get('session') == session and 'profile: default' in json.dumps(frame):
                    return frames
    raise AssertionError('the reply never streamed over /ws')


def python_running(config):
    """Whether any Python portal server runs for this server.json (or the copy the front writes for Python)."""
    found = subprocess.run(['pgrep', '-f', 'dashboard/serve.py'], capture_output=True, text=True).stdout.split()
    lines = [Path(f'/proc/{pid}/cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace') for pid in found if Path(f'/proc/{pid}/cmdline').exists()]
    return [line for line in lines if str(config.parent) in line]


def first_start(root):
    """Bun alone on an empty data dir (only the installer's local-token): it makes what serve.py makes on a
    first start, and the setup link it writes registers a passkey once."""
    sys.path.insert(0, str(root / 'portal/tests'))
    from conftest import Authenticator
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
        home = Path(tmp)
        data = home / 'portal'
        data.mkdir(mode=0o700)
        (data / 'local-token').write_text(secrets.token_urlsafe())
        pair = Pair(root, data, 'alone', cleanup, dict(HOME=tmp, PATH=os.environ['PATH']))
        pair.write_config(home=str(home / 'agent'))
        pair.start()
        assert not python_running(pair.config), python_running(pair.config)
        made = sorted(p.name for p in data.iterdir())
        for name in ('portal.db', 'vapid.pem', 'local-url', 'setup-link'):
            assert name in made, made
        assert oct(data.stat().st_mode & 0o777) == '0o700' and oct((data / 'setup-link').stat().st_mode & 0o777) == '0o600'
        assert oct((data / 'portal.db').stat().st_mode & 0o777) == '0o600' and oct((data / 'vapid.pem').stat().st_mode & 0o777) == '0o600'
        link = (data / 'setup-link').read_text().strip()
        assert link.startswith(pair.origin + '/#setup='), link
        setup = link.split('#setup=', 1)[1]

        def post(path, body, cookie=None):
            headers = {'Origin': pair.origin, 'Content-Type': 'application/json', **({'Cookie': cookie} if cookie else {})}
            try:
                with urlopen(Request(pair.origin + path, data=json.dumps(body).encode(), headers=headers), timeout=10) as res:
                    return res.status, res.headers, json.load(res)
            except HTTPError as exc:
                return exc.code, exc.headers, json.load(exc)

        key = Authenticator(rp_id='localhost', origin=pair.origin)
        status, _, options = post('/api/register/options', {'setup': setup})
        assert status == 200, options
        status, headers, body = post('/api/register/finish', {'challenge_id': options['challenge_id'], 'credential': key.create(options), 'label': 'smoke'})
        assert status == 200 and body == {'ok': True}, (status, body)
        cookie = headers['Set-Cookie'].split(';', 1)[0]
        with urlopen(Request(pair.origin + '/api/passkeys', headers={'Cookie': cookie}), timeout=10) as res:
            assert [p['label'] for p in json.load(res)] == ['smoke']
        status, _, body = post('/api/register/options', {'setup': setup})
        assert status == 403 and body == {'error': 'This setup link is invalid or used up.'}, (status, body)
        print(f'Bun alone on an empty data dir made {", ".join(made)}; its setup link registered a passkey that signs in, once')
        # A restart with a passkey registered writes no new setup link (serve.py's has_credentials check).
        stop(pair.child)
        (data / 'setup-link').unlink()
        pair.start()
        assert not (data / 'setup-link').exists()
        # A crash of the Bun server exits the service's process non-zero, so the service starts it again.
        bun = subprocess.run(['pgrep', '-f', f'front-main.ts {pair.config}'], capture_output=True, text=True).stdout.split()
        assert len(bun) == 1, bun
        os.kill(int(bun[0]), 9)
        pair.child.wait(timeout=10)
        assert pair.child.returncode not in (0, None), pair.child.returncode
        print(f'with a passkey, a restart wrote no setup link; a killed Bun server exited the service non-zero ({pair.child.returncode})')


def smoke(root, front):
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
        home = Path(tmp)
        data = home / 'portal'
        data.mkdir(mode=0o700)
        env = dict(HOME=tmp, PATH=os.environ['PATH'], NAKO_BUN_HOME=str(home / 'agent'))
        pair = Pair(root, data, front, cleanup, env)
        api = ports()
        while api in range(pair.port, pair.port + 4):
            api = ports()
        local, origin = pair.local, pair.origin
        token = secrets.token_urlsafe()
        (data / 'local-token').write_text(token)
        pair.write_config(home=str(home / 'agent'))
        pair.start()
        agent = subprocess.Popen([shutil.which('bun'), root / 'agent/bin/nako-bun.ts', 'serve', '--port', str(api),
                                  '--portal-dir', data, '--no-cron', '--no-mcp', '--no-discord', '--no-slack'], env=env)
        cleanup.callback(stop, agent)
        # `handoff` below replaces the agent with a process this script didn't start: stop whatever
        # still serves this disposable home, so no agent outlives the run.
        cleanup.callback(lambda: subprocess.run(['pkill', '-f', f'portal-dir {data} '], check=False))
        agent_token = lambda: (home / 'agent/api-token').read_text().strip()
        linked = lambda: request(f'http://127.0.0.1:{api}/api/status', agent_token())['transports']['portal']
        wait(linked, agent)
        request(local + '/profiles/default/presets', token, {'action': 'create', 'name': 'Smoke test', 'pick': {'provider': 'anthropic', 'model': 'claude-sonnet-5-5'}})
        session = request(local + '/sessions', token, {'title': 'sandbox', 'text': '/status', 'preset': 'Smoke test'})['session']
        transcript = local + '/sessions/' + session
        wait(lambda: answers(pair, token, transcript), agent)
        # Seed a historic failure in the disposable transcript and exercise the signed-in gateway route.
        with sqlite3.connect(home / 'agent/state.db') as state:
            state.execute("INSERT INTO messages(session_id, role, tool_name, content, timestamp) VALUES (?, 'tool', 'terminal', ?, ?)",
                          (session, '{"exit_code":7,"output":"test"}', time.time()))
        login = signed_in(data, root)
        url = f'http://127.0.0.1:{pair.port}/api/errors'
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
        promoted = subprocess.run([shutil.which('bun'), root / 'agent/bin/nako-bun.ts', 'handoff'],
                                  env=env, capture_output=True, check=True, timeout=10)
        assert promoted.stdout
        assert signed('/api/backend')['active'] == 'bun'
        # The process started above hands over to the new one and exits once its turns end; from
        # here the agent is watched through its API, not that process.
        agent = None
        request(transcript + '/messages', token, {'text': '/status'})
        wait(lambda: len(answers(pair, token, transcript)) == 2, agent)
        print('Portal and release CLI each promoted a new gateway; the original chat answered again')
        print('signed-in Portal found the historical tool failure through the agent gateway')
        print('portal created a chat, bun answered /status, and portal read the reply')
        python_polls, bun_polls, skipped = pollers(pair)
        if front == 'alone':
            # No Python process at all; Bun runs PR sync itself.
            assert not python_running(pair.config), python_running(pair.config)
            assert not skipped and not python_polls, (skipped, python_polls)
            if shutil.which('gh'):
                assert bun_polls, 'Bun alone never started PR sync'
            print(f'Bun alone: no Python process for this portal; Bun polled GitHub ({len(bun_polls)} line(s))')
        elif not front:
            # Python alone skips nothing; with gh on PATH its PR sync tries GitHub (and fails,
            # signed out): one poller, Python.
            assert not skipped, skipped
            if shutil.which('gh'):
                assert python_polls and not bun_polls, (python_polls, bun_polls)
            print(f'Python alone ran its own PR sync ({len(python_polls)} line(s)) and skipped nothing')
            return
        else:
            # Behind the front, Python starts no PR sync, restart watchdog or version check; only Bun polls.
            assert len(skipped) == 1, skipped
            assert not python_polls, python_polls
            if shutil.which('gh'):
                assert bun_polls, 'the Bun front never started PR sync'
            print(f'behind the front, Python skipped PR sync, the restart watchdog and the version check; '
                  f'only Bun polled GitHub ({len(bun_polls)} line(s), none from Python)')
        frames = asyncio.run(streamed(pair, login, session))
        wait(lambda: len(answers(pair, token, transcript)) == 3, agent)
        print(f'/ws streamed the reply to a chat sent through the app ({len(frames)} frames: {sorted({f.get("type") or f["kind"] for f in frames})})')
        # A Python gateway on other code is told 409 and the pair exits for its service to start again.
        try:
            urlopen(Request(local + '/gateway?code=stale', headers={'Authorization': 'Bearer ' + token}), timeout=3)
        except HTTPError as exc:
            assert exc.code == 409 and json.load(exc) == {'error': 'restart', 'code': 'sandbox'}
        else:
            raise AssertionError('a stale gateway was let in')
        pair.child.wait(timeout=15)
        assert pair.child.returncode != 0, pair.child.returncode
        print(f'a stale gateway got 409 and the pair exited ({pair.child.returncode}) for its service to restart it')
        for how in ('after the 409 handover', 'after a plain stop'):
            pair.start()
            wait(linked, agent, 30)
            count = len(answers(pair, token, transcript))
            request(transcript + '/messages', token, {'text': '/status'})
            wait(lambda: len(answers(pair, token, transcript)) == count + 1, agent, 30)
            if front == 'alone':
                assert not python_running(pair.config), python_running(pair.config)
            print(f'the pair started again {how}; the agent redialed and the chat answered')
            if how == 'after the 409 handover':
                # SIGTERM, as the service stops it: both children go and the pair exits 0.
                stop(pair.child)
                assert pair.child.returncode == 0, pair.child.returncode


def real_db(root, source, mode=True):
    """Python alone and the front (`mode`: True, or "alone" for Bun alone) each open their own copy of a real
    portal.db; signed-in reads must match."""
    reads = ['/api/me', '/api/groups', '/api/model-picks', '/api/passkeys', '/api/backend', '/api/inbox',
             '/api/sessions', '/api/environments', '/api/release', '/api/timings']
    seen = []
    with tempfile.TemporaryDirectory() as base:
        base = Path(base)
        # Copied as files: the source is never opened as a database, so nothing touches its WAL.
        for suffix in ('', '-wal', '-shm'):
            if Path(str(source) + suffix).exists():
                shutil.copy2(str(source) + suffix, base / f'portal.db{suffix}')
        with sqlite3.connect(base / 'portal.db') as copy:
            assert copy.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        # One login for both runs, and one port pair: the answers then differ only if the servers do.
        login = signed_in(base, root)
        port = ports(4)
        for front in (False, mode):
            with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
                home = Path(tmp)
                data = home / 'portal'
                data.mkdir(mode=0o700)
                for file in base.glob('portal.db*'):
                    shutil.copy2(file, data / file.name)
                (data / 'local-token').write_text(secrets.token_urlsafe())
                env = dict(HOME=tmp, PATH=os.environ['PATH'])
                pair = Pair(root, data, front, cleanup, env, port)
                pair.write_config(home=str(home / 'agent'))
                pair.start()
                answers = []
                for path in reads:
                    req = Request(pair.origin + path, headers={'Cookie': 'portal=' + login})
                    try:
                        with urlopen(req, timeout=10) as res:
                            answers.append((path, res.status, res.read()))
                    except HTTPError as exc:
                        answers.append((path, exc.code, exc.read()))
                seen.append(answers)
                stop(pair.child)
                # The next run takes the same ports once these are free.
                wait(lambda: not any(listening(port + n) for n in range(4)), None, 15)
    differ = [path for (path, *a), (_, *b) in zip(*seen) if a != b]
    for (path, *a), (_, *b) in zip(*seen):
        if a != b:
            print(f'{path}: python {a[0]} {a[1][:600]!r}\n{path}: front  {b[0]} {b[1][:600]!r}', file=sys.stderr)
    assert not differ, f'the front read the real portal.db differently on {differ}'
    print(f'a copy of {source.name} opened under Python alone and under {"Bun alone" if mode == "alone" else "the front"}: {len(reads)} signed-in reads equal')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--front', action='store_true')
    modes.add_argument('--alone', action='store_true')
    parser.add_argument('--release', type=Path, default=ROOT)
    parser.add_argument('--portal-db', type=Path)
    args = parser.parse_args()
    mode = 'alone' if args.alone else args.front
    if args.alone:
        first_start(args.release.resolve())
    smoke(args.release.resolve(), mode)
    if args.portal_db:
        real_db(args.release.resolve(), args.portal_db.resolve(), mode or True)
